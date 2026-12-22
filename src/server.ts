import { startWorkspaceJobs } from './runtime/workspace-jobs.ts';
import {
  acceptsOperatorRequest,
  matchesOperatorSession,
  privateResponseHeaders,
} from './http/request-policy.ts';
import { onboardingRoutes } from './http/onboarding.ts';
import { configuredVault } from './vault/cipher.ts';
import { ArtifactSharing, readSharedArtifact } from './artifact-sharing/sharing.ts';
import { artifactShareRoutes, publicArtifactRoutes } from './http/artifact-shares.ts';
import { workspaceRoutes, webhookRoute } from './http/workspace-tools.ts';
import { readBotProgress } from './storage/bot-progress.ts';
import { createBotProgressStreams } from './http/bot-progress.ts';
import { NotificationService } from './notifications/service.ts';
import { createNotificationTransport } from './notifications/transport.ts';
import { notificationRoutes } from './http/notifications.ts';
import { secretSubmissions } from './http/secret-submission.ts';
import { vaultRoutes } from './http/vault.ts';
import { modelSettingsRoutes } from './http/model-settings.ts';
import { credentialRoutes } from './http/credentials.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { CORE_TOOL_CATALOG } from '../shared/contracts/tool-capability.ts';
import { record } from '../shared/contracts/validation.ts';
import { ConnectionError } from './connections/http.ts';
import { ConnectionRepository } from './connections/repository.ts';
import { ConnectionService } from './connections/service.ts';
import { createDesktopRelay } from './desktop-relay.ts';
import { artifactsRoutes } from './http/artifacts.ts';
import { createOperatorAuth } from './http/auth.ts';
import { botResourceRoutes } from './http/bot-resources.ts';
import { connectionsRoutes } from './http/connections.ts';
import { agentPluginRoutes } from './http/agent-plugins.ts';
import { desktopsRoutes } from './http/desktops.ts';
import { data, json, stringField } from './http/primitives.ts';
import { tasksRoutes } from './http/tasks.ts';
import { workersRoutes } from './http/workers.ts';
import { logWorkerRouteFailure } from './http/worker-failure-log.ts';
import { Lab } from './lab.ts';
import type {
  OperatorSession,
  RuntimeConfig,
  RuntimeDeps,
  RuntimeHandle,
  WorkspaceApp,
} from './runtime-types.ts';
import { Store } from './store.ts';
import { TenancyStore } from './tenancy/store.ts';

export function createApp(
  config: RuntimeConfig,
  deps: RuntimeDeps,
  store: Store,
): Promise<WorkspaceApp>;
export function createApp(
  config: RuntimeConfig,
  deps: RuntimeDeps,
  store: Store | TenancyStore,
): Promise<RuntimeHandle>;
export async function createApp(
  config: RuntimeConfig,
  deps: RuntimeDeps,
  store: Store | TenancyStore,
): Promise<RuntimeHandle | WorkspaceApp> {
  if (config.multiUser) {
    if (!(store instanceof TenancyStore))
      throw new Error('Private workspaces require a tenant store');
    const { createTenantApp } = await import('./tenancy/runtime.ts');
    return createTenantApp(config, deps, store, createApp);
  }
  if (!(store instanceof Store)) throw new Error('Workspace runtime requires a workspace store');
  // Read the current setting, including for workspaces opened before activation.
  const dispatch = deps.dispatch;
  deps = {
    ...deps,
    dispatch: async (name, ...args) => {
      if (config.executionEnabled === false)
        throw new Error('Bot execution is disabled until provider setup is complete');
      return dispatch(name, ...args);
    },
  };
  const requireMembership = async () => {
    if (!deps.assertMembership) throw new Error('Workspace membership check is unavailable');
    return deps.assertMembership();
  };
  const owned = <T>(fn: () => T | Promise<T>) =>
    store.transaction(async () => {
      await deps.assertMembership?.();
      const result = await fn();
      await deps.assertMembership?.();
      return result;
    });
  const requestData = async (req: IncomingMessage, limit?: number) => {
    const value = record(await data(req, limit));
    await deps.assertMembership?.();
    return value;
  };
  const lab = await Lab.open(store, config, deps);
  let accepting = !config.managedReadiness,
    closePromise: Promise<void> | undefined;
  const isReady = () => accepting && !store.failure && !store.closed && !lab.closing;
  const appOrigin = config.appUrl || `http://127.0.0.1:${config.port}`;
  const artifactSharing =
    deps.artifactSharing ??
    new ArtifactSharing(store, config.bridgeSecret, appOrigin, config.tenantScope);
  const notifications = new NotificationService(
    store,
    deps.notificationTransport ?? createNotificationTransport(),
    appOrigin,
  );
  await notifications.initialize();
  const connections = await new ConnectionService({
    repository: new ConnectionRepository(store),
    credentialCipher: deps.vaultCipher === undefined ? configuredVault() : deps.vaultCipher,
    redirectUri: `${appOrigin}/api/connections/callback`,
    ...deps.connections,
    ...(config.tenantScope ? { scope: config.tenantScope } : {}),
  }).init();
  lab.connections = connections;
  let desktopRelay: ReturnType<typeof createDesktopRelay> | undefined;
  const endedSessions = new Map<string, Promise<void>>();
  let progressStreams: ReturnType<typeof createBotProgressStreams> | undefined;
  const endSession = (id: string) => {
    const existing = endedSessions.get(id);
    if (existing) return existing;
    desktopRelay?.endSession(id);
    progressStreams?.endSession(id);
    connections.clearSession(id);
    for (const [key, flow] of connectorFlows) if (flow.sessionId === id) connectorFlows.delete(key);
    const ended = notifications.endSession(id).then(() => {});
    endedSessions.set(id, ended);
    return ended;
  };
  const auth = createOperatorAuth(
    { config, deps, connections, requireMembership, requestData },
    appOrigin,
    (id) => {
      void endSession(id).catch(() => console.error('Notification session cleanup failed'));
    },
  );
  const { identity, operator, connectorFlows, flowCookie } = auth;
  progressStreams = createBotProgressStreams({
    changes: store.changes,
    read: (botId) =>
      owned(async () => {
        await store.bot(botId);
        return readBotProgress(store, botId);
      }),
    authorize: async (request, original, includeCompany) => {
      if (!isReady() || endedSessions.has(original.id)) return false;
      const current: (OperatorSession & { companyId?: string }) | null = deps.authenticateProgress
        ? await deps.authenticateProgress(request, includeCompany)
        : await operator(request);
      if (!current || current.id !== original.id || Date.now() >= current.expiresAt) return false;
      if (
        (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
          (key) => current[key] !== original[key],
        )
      )
        return false;
      try {
        if (!deps.authenticateProgress) await deps.assertMembership?.();
      } catch {
        return false;
      }
      if (!isReady() || endedSessions.has(original.id)) return false;
      return { companyId: current.companyId };
    },
  });
  const routeContext = {
    submissions: secretSubmissions(),
    lab,
    store,
    config,
    deps,
    connections,
    owned,
    requestData,
    requireMembership,
    connectorFlows,
    flowCookie,
    get desktopRelay() {
      return desktopRelay;
    },
  };
  const origins = () =>
    config.hosted
      ? [appOrigin]
      : [
          appOrigin,
          config.publicUrl,
          `http://127.0.0.1:${config.port}`,
          `http://localhost:${config.port}`,
        ];
  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<unknown> => {
    privateResponseHeaders(res);
    let path = '';
    try {
      path = new URL(req.url || '/', 'http://localhost').pathname;
      if (path === '/healthz') return json(res, isReady() ? 200 : 503, { ok: isReady() });
      if (!isReady()) return json(res, 503, { error: 'Bot runtime is not ready' });
      if (await webhookRoute(routeContext, req, res, path)) return;
      if (
        await publicArtifactRoutes(req, res, path, (token) =>
          readSharedArtifact(store, config.bridgeSecret, token),
        )
      )
        return;
      if (!acceptsOperatorRequest(req, path, origins()))
        return json(res, 403, { error: 'Same-origin JSON request required' });
      if (path === '/api/auth/logout' && req.method === 'POST') {
        const leaving = await operator(req);
        if (leaving) await endSession(leaving.id);
      }
      if (await auth.handle(req, res, path)) return;
      if (path.startsWith('/api/')) {
        const operatorSession = await operator(req);
        if (
          !operatorSession ||
          (config.tenantScope &&
            (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
              (key) => operatorSession[key] !== config.tenantScope![key],
            ))
        )
          return json(res, 401, { error: 'Sign in to LottaBots' });
        if (!path.startsWith('/api/auth/') && !matchesOperatorSession(req.headers, operatorSession))
          return json(res, 401, { error: 'Your sign-in changed' });
        const principal = config.tenantScope
          ? { ...config.tenantScope, authorize: requireMembership }
          : undefined;
        if (path === '/api/auth/session' && req.method === 'GET')
          return json(res, 200, {
            user: { id: operatorSession.userId || 'local', label: 'Your Bot Hub' },
            workspaceId: operatorSession.workspaceId || 'local',
            authorizationVersion: operatorSession.authorizationVersion || 0,
          });
        if (await connectionsRoutes(routeContext, req, res, path, operatorSession, principal))
          return;
        if (await agentPluginRoutes(routeContext, req, res, path)) return;
        if (await notificationRoutes(notifications, req, res, path, operatorSession, requestData))
          return;
        if (await modelSettingsRoutes(routeContext, req, res, path)) return;
        if (await onboardingRoutes(routeContext, req, res, path)) return;
        if (path === '/api/tool-catalog' && req.method === 'GET')
          return json(res, 200, { version: 1, tools: CORE_TOOL_CATALOG });
        if (path === '/api/multiplayer' && req.method === 'GET')
          return json(res, 200, {
            enabled: false,
            reason: 'Company collaboration requires individual sign-in and a company workspace.',
            company: null,
            currentUser: null,
            ownedBots: [],
            joinedBots: [],
            invitations: [],
            threads: [],
          });
        if (path === '/api/state' && req.method === 'GET') return json(res, 200, await lab.state());
        const progressRoute = /^\/api\/bots\/([a-z0-9-]{1,128})\/progress$/.exec(path);
        if (progressRoute && req.method === 'GET')
          return await progressStreams!.serve(req, res, progressRoute[1], operatorSession);
        if (path === '/api/bots' && req.method === 'POST') {
          const input = await requestData(req);
          return json(
            res,
            201,
            await owned(() => store.createBot(input, stringField(input.requestId, 'Request ID'))),
          );
        }
        if (await vaultRoutes(routeContext, req, res, path, operatorSession)) return;
        if (await credentialRoutes(routeContext, req, res, path, operatorSession)) return;
        if (await artifactShareRoutes(routeContext, artifactSharing, req, res, path)) return;
        if (await artifactsRoutes(routeContext, req, res, path)) return;
        if (await workspaceRoutes(routeContext, req, res, path)) return;
        if (await botResourceRoutes(routeContext, req, res, path)) return;
        if (await tasksRoutes(routeContext, req, res, path)) return;
        if (await desktopsRoutes(routeContext, req, res, path, operatorSession)) return;
      }
      if (await workersRoutes(routeContext, req, res, path)) return;
      return json(res, 404, { error: 'Not found' });
    } catch (error) {
      const code = typeof record(error).code === 'string' ? String(record(error).code) : undefined;
      const message = error instanceof Error ? error.message : String(error);
      const status = [
        'model_settings_conflict',
        'note_version_conflict',
        'tool_policy_conflict',
        'reminder_version_conflict',
        'skill_version_conflict',
      ].includes(code || '')
        ? 409
        : 400;
      logWorkerRouteFailure({
        path,
        error,
        httpStatus: res.headersSent ? res.statusCode : status,
        ...(config.tenantScope ? { workspaceId: config.tenantScope.workspaceId } : {}),
        renderRequestId: req.headers['rndr-id'],
      });
      if (!res.headersSent)
        json(res, status, {
          error:
            config.tenantScope && code !== 'bot_cleanup_pending'
              ? 'Request could not be completed'
              : message,
          ...(code ? { code } : {}),
          ...(error instanceof ConnectionError && error.authorizationOrigin
            ? { authorizationOrigin: error.authorizationOrigin }
            : {}),
        });
      else res.end();
    }
  };
  // Tenant auth state is in memory. Expire it independently of database work.
  let cleanup: NodeJS.Timeout | undefined;
  const startCleanup = () => {
    if (!store.tenantScoped || cleanup || !isReady() || !auth.needsSweep()) return;
    cleanup = setInterval(() => {
      auth.sweep();
      if (!auth.needsSweep()) {
        clearInterval(cleanup);
        cleanup = undefined;
      }
    }, 1000);
    cleanup.unref();
  };
  const server = createServer((req, res) => {
    void handleRequest(req, res).finally(startCleanup);
  });
  desktopRelay = createDesktopRelay({
    server,
    session: (id) => lab.session(id),
    authenticate: operator,
    assertMembership: deps.assertMembership,
    isReady: () => isReady() && config.executionEnabled !== false,
    origins: origins(),
  });
  const stopJobs = startWorkspaceJobs(isReady, lab, notifications, () => auth.sweep());
  return {
    server,
    lab,
    connections,
    identity,
    isReady,
    endSession,
    activate() {
      if (store.failure || store.closed || lab.closing)
        throw new Error('Runtime cannot become ready');
      accepting = true;
    },
    close() {
      if (closePromise) return closePromise;
      accepting = false;
      lab.closing = true;
      const pendingJobs = stopJobs();
      clearInterval(cleanup);
      notifications.close();
      progressStreams?.close();
      closePromise = (async () => {
        const failures: unknown[] = [];
        const settle = async (work: Promise<unknown>[]) => {
          for (const result of await Promise.allSettled(work))
            if (result.status === 'rejected') failures.push(result.reason as unknown);
        };
        try {
          await settle([
            lab.atomic(async () => {
              for (const task of await store.tasks())
                if (['running', 'dispatching'].includes(task.status))
                  await lab.pause(
                    task.botId,
                    'The app is stopping. Send a new message to continue.',
                  );
            }),
          ]);
          await settle([
            Promise.resolve().then(() => desktopRelay!.close()),
            Promise.resolve().then(() => auth.close()),
            Promise.resolve().then(() => connections.close()),
            pendingJobs,
          ]);
          await settle([lab.close()]);
        } finally {
          await settle([
            Promise.resolve().then(async () => {
              server.closeAllConnections();
              await new Promise<void>((resolve) => server.close(() => resolve()));
            }),
          ]);
        }
        if (failures.length) throw new AggregateError(failures, 'Runtime shutdown failed');
      })();
      return closePromise;
    },
  };
}
// start.ts imports this module; awaiting it at top level deadlocks the import cycle.
if (process.argv[1] === fileURLToPath(import.meta.url))
  void import('./runtime/start.ts')
    .then(({ startRuntime }) => startRuntime())
    .catch(() => {
      console.error('Bot runtime failed to start. Check configuration and database availability.');
      process.exit(1);
    });
