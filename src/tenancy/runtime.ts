import { normalizeModelSelection } from '../../shared/contracts/model-settings.ts';
import { tenantMaintenance } from './maintenance.ts';
import { startMaintenanceJobs } from '../runtime/maintenance-jobs.ts';
import { OKTA_SIGN_IN_PATH } from '../../shared/contracts/session.ts';
import {
  acceptsOperatorRequest,
  matchesOperatorSession,
  privateResponseHeaders,
} from '../http/request-policy.ts';
import { slackEventsRoute, slackSettingsRoute } from '../http/slack.ts';
import { SlackService } from '../slack/service.ts';
import { SlackSignIn } from '../slack/sign-in.ts';
import { SlackPeoplePhotos } from '../slack/people-photos.ts';
import { peoplePhotoRoute } from '../http/people-photo.ts';
import type { RenderFailureDelivery } from '../triggers/render-failure.ts';
import {
  ArtifactSharing,
  decodeArtifactShare,
  readSharedArtifact,
} from '../artifact-sharing/sharing.ts';
import { publicArtifactRoutes } from '../http/artifact-shares.ts';
import { readTriggerCapability, verifyTriggerCapability } from '../triggers/capability.ts';
import { renderFailureRoute } from '../triggers/render-failure.ts';
import { receiveEvent } from '../triggers/service.ts';
import { teamTaskControl } from '../installation/task-control.ts';
import { hostedOrigin, workflowScope } from './workflow-callback.ts';
import { invitations } from '../installation/http.ts';
import { createTeamIdentity } from '../identity/team-key.ts';
import { json } from '../http/primitives.ts';
import { MultiplayerService } from '../multiplayer/service.ts';
import { handleMultiplayer } from '../http/multiplayer.ts';
import { handlePeopleConversations } from '../http/people-conversations.ts';
import { PeopleConversations } from '../multiplayer/conversations.ts';
import { GIT_ROUTE } from '../github/capability.ts';
import type {
  RuntimeConfig,
  RuntimeDeps,
  RuntimeHandle,
  WorkspaceApp,
  OperatorSession,
} from '../runtime-types.ts';
import type { TenancyStore } from './store.ts';
import type { Store } from '../store.ts';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { record } from '../../shared/contracts/validation.ts';
type WorkspaceFactory = (
  config: RuntimeConfig,
  deps: RuntimeDeps,
  store: Store,
) => Promise<WorkspaceApp>;
type ScopedApp = WorkspaceApp & { scope: Authorization };
import { createServer } from 'node:http';
import { equal } from '../session.ts';
import { createOidcIdentity } from '../identity/oidc.ts';
import { createRenderOktaIdentity } from '../identity/render-okta.ts';
import { browserSignOut } from '../identity/browser-sign-out.ts';
import { tenantContext, workspacePrefix, workspaceSecret } from './capability.ts';
import type { IncomingMessage } from 'http';

/** One isolated Lab and credential broker per personal workspace. */
export async function createTenantApp(
  config: RuntimeConfig,
  deps: RuntimeDeps,
  tenancy: TenancyStore,
  createWorkspaceApp: WorkspaceFactory,
): Promise<
  RuntimeHandle & {
    identity:
      | ReturnType<typeof createTeamIdentity>
      | ReturnType<typeof createOidcIdentity>
      | ReturnType<typeof createRenderOktaIdentity>;
    apps: Map<string, ScopedApp>;
  }
> {
  if (
    [config.oidc, config.renderOkta, config.teamKeys].filter(Boolean).length !== 1 ||
    config.password ||
    !tenancy.scopedStore
  )
    throw new Error('Private workspaces require individual sign-in and a migrated tenant store');
  const apps = new Map<string, ScopedApp>(),
    opening = new Map<string, Promise<ScopedApp>>();
  const appOrigin = config.appUrl || config.publicUrl;
  const control =
    config.ownerControlsTasks &&
    config.hosted &&
    config.teamService &&
    config.teamKeys &&
    hostedOrigin(appOrigin)
      ? await teamTaskControl(config.teamService, () => apps.values(), config, config.workflowSetup)
      : undefined;
  const execution = () => control?.enabled ?? config.executionEnabled;
  const configured = () => control?.enabled ?? config.agentConfigured;
  let accepting = !config.managedReadiness,
    closing = false,
    closePromise: Promise<void> | undefined;
  const isReady = () => accepting && !closing && !tenancy.failure && !tenancy.closed;
  const endSession = (id: string) => {
    return Promise.all([...apps.values()].map((app) => app.endSession(id))).then(() => {});
  };
  const identityOptions = {
    ...deps.identity,
    onSessionEnd: (id: string) => {
      void endSession(id).catch(() => console.error('Notification session cleanup failed'));
    },
    authorizeIdentity: async (
      claims: { issuer: string; subject: string; displayName?: string },
      options?: { returning: boolean; includeCompany: boolean },
    ) => {
      if (!config.renderOkta) return tenancy.resolveIdentity(claims);
      if (options?.returning) return tenancy.resolveActiveSession(claims, options.includeCompany);
      const scope = config.renderOkta.selfService
        ? await tenancy.onboardOktaIdentity(claims)
        : await tenancy.resolveIdentity(claims);
      if (options?.includeCompany)
        return { ...scope, companyId: (await tenancy.companyIdentity(scope))?.company.id };
      return tenancy.assertMembership(scope);
    },
  };
  const proxyIdentity = config.renderOkta
    ? createRenderOktaIdentity({ ...config.renderOkta, ...identityOptions })
    : null;
  const oidcIdentity = config.oidc
    ? createOidcIdentity({
        maxSessions: 128,
        ...config.oidc,
        secureCookies: !!config.secureCookies,
        ...identityOptions,
      })
    : null;
  const team = config.teamKeys
    ? createTeamIdentity(tenancy, {
        secureCookies: config.secureCookies,
        gatewayClientSecret: config.gatewayClientSecret,
        onEnd: endSession,
        service: config.teamService,
      })
    : null;
  const identity = team || proxyIdentity || oidcIdentity!;
  const browserSignOutState = browserSignOut(!!config.secureCookies);
  const validSession = async (
    req: IncomingMessage,
    {
      signingIn = false,
      includeCompany = false,
    }: { signingIn?: boolean; includeCompany?: boolean } = {},
  ): Promise<(OperatorSession & Authorization & { companyId?: string }) | null> => {
    if (proxyIdentity && !signingIn && browserSignOutState.isSignedOut(req.headers.cookie))
      return null;
    const session = team
      ? team.authenticate(req)
      : await (proxyIdentity
          ? proxyIdentity.authenticate(req, includeCompany)
          : oidcIdentity!.authenticate(req.headers.cookie || ''));
    if (!session) return null;
    try {
      const context = tenantContext(session);
      // Okta revalidates in the resolver after token and userinfo verification.
      if (!proxyIdentity) {
        if (includeCompany)
          return {
            ...session,
            ...context,
            companyId: (await tenancy.companyIdentity(context))?.company.id,
          };
        await tenancy.assertMembership(context);
      }
      return { ...session, ...context };
    } catch {
      identity.revokeUser(session.userId || '');
      return null;
    }
  };
  async function workspace(rawScope: unknown): Promise<ScopedApp> {
    if (closing) throw new Error('Runtime is stopping');
    const scope = Object.freeze(tenantContext(rawScope)),
      id = scope.workspaceId;
    const prior = apps.get(id);
    if (
      prior &&
      prior.scope.authorizationVersion === scope.authorizationVersion &&
      prior.scope.userId === scope.userId
    )
      return prior;
    if (opening.has(id)) {
      await opening.get(id);
      return workspace(scope);
    }
    const pending = (async () => {
      if (prior) {
        apps.delete(id);
        await prior.close();
      }
      const assertMembership = () => tenancy.assertMembership(scope);
      const initialProvider = config.modelProvider,
        initialModel = config.model;
      const app = await createWorkspaceApp(
        {
          ...config,
          get executionEnabled() {
            return execution();
          },
          get agentConfigured() {
            return configured();
          },
          multiUser: false,
          oidc: undefined,
          renderOkta: undefined,
          teamKeys: undefined,
          teamService: undefined,
          workflowSetup: undefined,
          password: undefined,
          tenantScope: scope,
          renderFailureWebhook: undefined,
          slack: undefined,
          bridgeSecret: workspaceSecret(config.bridgeSecret, scope),
          publicUrl: config.publicUrl + workspacePrefix(scope),
        },
        {
          ...deps,
          artifactSharing: new ArtifactSharing(
            tenancy.scopedStore(id),
            config.bridgeSecret,
            config.appUrl || config.publicUrl,
            scope,
          ),
          authenticate: validSession,
          authorizeMultiplayerExecution: async (bot, task) => {
            await multiplayer.authorizeExecution(scope, bot, task);
            await slack.authorizeExecution(scope, bot);
          },
          multiplayerTools: { execute: (context) => multiplayer.executeTool(scope, context) },
          assertMembership,
          authenticateProgress: (request, includeCompany) =>
            validSession(request, { includeCompany }),
          dispatch: async (name: string, ...args: unknown[]) => {
            await assertMembership();
            if (control && !control.canDispatch) throw Error('Team task dispatch is paused');
            const context =
              config.hosted && config.teamService
                ? workflowScope(scope, config.bridgeSecret, appOrigin, name, args[0])
                : scope;
            return deps.dispatch(name, ...args, context);
          },
        },
        tenancy.scopedStore(id),
      );
      if (closing) {
        await app.close();
        throw new Error('Runtime is stopping');
      }
      // A workspace may have opened across an owner changing the installation default.
      if (control) {
        app.lab.store.modelCatalog.directory = config.modelDirectory;
        app.lab.store.modelCatalog.directories = config.modelDirectories;
      }
      if (control && (initialProvider !== config.modelProvider || initialModel !== config.model))
        app.lab.store.defaultModel = normalizeModelSelection({
          provider: config.modelProvider,
          model: config.model,
        });
      const scoped = Object.assign(app, { scope });
      if (accepting) scoped.activate();
      apps.set(id, scoped);
      return scoped;
    })();
    opening.set(id, pending);
    try {
      return await pending;
    } finally {
      opening.delete(id);
    }
  }
  const peoplePhotos = new SlackPeoplePhotos(tenancy, config.slack);
  const multiplayer = new MultiplayerService(tenancy, workspace, peoplePhotos);
  const conversations = new PeopleConversations(multiplayer, peoplePhotos);
  const slack = new SlackService(
    tenancy,
    multiplayer,
    config.slack,
    () => isReady() && execution() !== false,
  );
  const slackSignIn = new SlackSignIn(slack.repository, config.slack, appOrigin);
  const server = createServer((req, res) => {
    void (async () => {
      privateResponseHeaders(res);
      try {
        const path = new URL(req.url || '/', 'http://localhost').pathname;
        if (path === '/healthz') return json(res, isReady() ? 200 : 503, { ok: isReady() });
        if (!isReady()) return json(res, 503, { error: 'Bot runtime is not ready' });
        if (!acceptsOperatorRequest(req, path, [appOrigin]))
          return json(res, 403, { error: 'Same-origin JSON request required' });
        if (
          await publicArtifactRoutes(req, res, path, async (token) => {
            const capability = decodeArtifactShare(config.bridgeSecret, token);
            if (!capability.scope) throw new Error('Share unavailable');
            await tenancy.assertMembership(capability.scope);
            return readSharedArtifact(
              tenancy.scopedStore(capability.scope.workspaceId),
              config.bridgeSecret,
              token,
            );
          })
        )
          return;
        const deliver = async (delivery: RenderFailureDelivery, token: string) => {
          if (execution() === false) throw new Error('Execution disabled');
          const capability = readTriggerCapability(token);
          if (!capability.scope) throw new Error('Workspace scope required');
          const scope = capability.scope;
          const secret = workspaceSecret(config.bridgeSecret, scope);
          verifyTriggerCapability(token, secret);
          await tenancy.assertMembership(scope);
          const app = await workspace(scope);
          if (!app.isReady()) throw new Error('Bot Hub unavailable');
          return app.lab.store.transaction(async () => {
            await tenancy.assertMembership(scope);
            const result = await receiveEvent(
              app.lab,
              capability.triggerId,
              token,
              secret,
              delivery.deliveryId,
              delivery.payload,
              scope,
              delivery.authenticatedAt,
            );
            await tenancy.assertMembership(scope);
            return result;
          });
        };
        if (
          (await slackEventsRoute(req, res, path, slack)) ||
          (await renderFailureRoute(req, res, path, config.renderFailureWebhook, deliver))
        )
          return;

        if (path.startsWith('/hooks/') || path.startsWith('/workspaces/hooks/')) {
          const token = req.headers.authorization?.replace(/^Bearer /, '') || '';
          const capability = readTriggerCapability(token);
          if (!capability.scope) return json(res, 401, { error: 'Unauthorized' });
          verifyTriggerCapability(token, workspaceSecret(config.bridgeSecret, capability.scope));
          await tenancy.assertMembership(capability.scope);
          const app = await workspace(capability.scope);
          app.server.emit('request', req, res);
          return;
        }
        if (team && (await team.handle(req, res, path))) return;
        if (path === '/api/auth/config' && req.method === 'GET')
          return json(res, 200, {
            mode: config.renderOkta ? 'render-okta' : 'oidc',
            configured: true,
          });
        if (path === '/login')
          return json(res, 403, {
            error: 'Use individual sign-in. Shared passwords are disabled.',
          });
        if (path === '/api/auth/login' && req.method === 'POST') {
          if (config.renderOkta) {
            try {
              await validSession(req, { signingIn: true });
            } catch (error) {
              if (record(error).code !== 'sign_in_failed') throw error;
            }
            res.setHeader('Set-Cookie', browserSignOutState.cookie(false));
            return json(res, 200, { authorizationUrl: OKTA_SIGN_IN_PATH });
          }
          const result = await oidcIdentity!.beginLogin(req.headers.cookie || '');
          res.setHeader('Set-Cookie', result.setCookie);
          return json(res, 200, { authorizationUrl: result.authorizationUrl });
        }
        if (path === '/api/auth/callback' && req.method === 'GET') {
          if (config.renderOkta) return json(res, 404, { error: 'Sign-in is handled by Render' });
          try {
            const result = await oidcIdentity!.completeLogin({
              callbackUrl: new URL(req.url || '/', config.appUrl).href,
              flowCookie: req.headers.cookie || '',
            });
            res.setHeader('Set-Cookie', result.setCookies);
            res.writeHead(303, { Location: '/' });
          } catch {
            res.setHeader('Set-Cookie', oidcIdentity!.clearFlowCookie());
            res.writeHead(303, { Location: '/?auth_error=sign_in_failed' });
          }
          return res.end();
        }
        if (path === '/api/auth/logout' && req.method === 'POST') {
          const leaving = await validSession(req);
          if (leaving) await endSession(leaving.id);
          if (config.renderOkta) {
            proxyIdentity!.logout(req);
            res.setHeader('Set-Cookie', browserSignOutState.cookie(true));
            return json(res, 200, { ok: true, redirectUrl: OKTA_SIGN_IN_PATH });
          }
          res.setHeader('Set-Cookie', oidcIdentity!.logout(req.headers.cookie || '').setCookies);
          return json(res, 200, { ok: true });
        }
        if (path.startsWith('/api/')) {
          const session = await validSession(req);
          if (!session) return json(res, 401, { error: 'Sign in to LottaBots' });
          if (path === '/api/auth/session' && req.method === 'GET')
            return json(res, 200, {
              ...(await tenancy.sessionProfile(session)),
              ...(team && config.teamService ? { teamInvitations: true } : {}),
            });
          if (!matchesOperatorSession(req.headers, session))
            return json(res, 401, { error: 'Your sign-in changed' });
          if (path === '/api/team/tasks' || path === '/api/team/workflow') {
            if (!control)
              return json(res, 403, {
                error: 'Task controls are unavailable on this installation.',
              });
            if (path === '/api/team/workflow')
              return await control.workflow(req, res, session, isReady);
            return await control.update(req, res, session);
          }
          if (path === '/api/team/invitations') {
            if (!team || !config.teamService)
              return json(res, 404, { error: 'Invitations disabled' });
            return invitations(req, res, config.teamService, session, appOrigin, {
              provider: config.modelProvider,
              enabled: execution() !== false && configured(),
              canManageTasks: !!control,
            });
          }
          if (await slackSettingsRoute(req, res, path, slack, session, slackSignIn, appOrigin))
            return;
          if (await peoplePhotoRoute(req, res, path, session, peoplePhotos)) return;
          if (await handlePeopleConversations(conversations, session, req, res, path)) return;
          if (await handleMultiplayer(multiplayer, session, req, res, path)) return;
          const app = await workspace(session);
          if (!app.isReady()) return json(res, 503, { error: 'Bot Hub unavailable' });
          app.server.emit('request', req, res);
          return;
        }
        // Tenant path is only routing. The child verifies its workspace-specific
        // worker secret or unique guest capability before returning any contents.
        const route = /^\/workspaces\/(ws_[a-f0-9-]{36})(\/(?:internal|bridge)\/.*)$/.exec(path);
        if (route) {
          const app = apps.get(route[1]),
            bearer = req.headers.authorization?.replace(/^Bearer /, '') || '';
          if (!app) return json(res, 401, { error: 'Unauthorized' });
          let expected;
          if (route[2].startsWith('/internal/'))
            expected = workspaceSecret(config.bridgeSecret, app.scope);
          else {
            const id = /^\/bridge\/([a-f0-9-]+)\//.exec(route[2])?.[1];
            expected = id ? app.lab.sessions.get(id)?.token : undefined;
          }
          if (!GIT_ROUTE.test(route[2]) && (!expected || !equal(bearer, expected)))
            return json(res, 401, { error: 'Unauthorized' });
          await tenancy.assertMembership(app.scope);
          req.url = (req.url || '/').slice(`/workspaces/${route[1]}`.length);
          app.server.emit('request', req, res);
          return;
        }
        return json(res, 404, { error: 'Not found' });
      } catch (error) {
        if (record(error).code === 'operator_denied')
          return json(res, 403, {
            error: config.renderOkta?.selfService
              ? 'Your account cannot access this Bot Hub. Contact the app owner if access was revoked or setup failed.'
              : 'Your Render account does not have a Bot Hub yet. Ask the app owner to provision access.',
            code: 'operator_denied',
          });
        if (record(error).code === 'sign_in_failed')
          return json(res, 401, {
            error: 'Your Okta sign-in could not be verified. Sign in again.',
            code: 'sign_in_failed',
          });
        return json(res, 403, { error: 'Bot Hub access unavailable' });
      }
    })();
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    void (async () => {
      if (!isReady()) throw new Error('Unavailable');
      const path = new URL(req.url || '/', 'http://localhost').pathname;
      if (/^\/api\/desktops\/[a-f0-9-]+\/vnc$/.test(path)) {
        const session = await validSession(req);
        if (!session) throw new Error('Unauthorized');
        const app = await workspace(session);
        if (!app.isReady()) throw new Error('Unavailable');
        app.server.emit('upgrade', req, socket, head);
        return;
      }
      const route = /^\/workspaces\/(ws_[a-f0-9-]{36})(\/bridge\/([a-f0-9-]+)\/vnc)$/.exec(path);
      if (!route) throw new Error('Unknown workspace route');
      const app = apps.get(route[1]),
        s = app?.lab.sessions.get(route[3]);
      if (!app || !s || !equal(req.headers.authorization?.replace(/^Bearer /, ''), s.token))
        throw new Error('Unauthorized');
      await tenancy.assertMembership(app.scope);
      req.url = (req.url || '/').slice(`/workspaces/${route[1]}`.length);
      app.server.emit('upgrade', req, socket, head);
    })().catch(() => {
      if (!socket.destroyed)
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
  });
  // Revocation also clears credentials, cancels tasks and terminates known
  // sandboxes, including when the user is no longer making browser requests.
  const maintenance = tenantMaintenance(
    tenancy,
    apps,
    slack,
    multiplayer,
    async (app) => {
      identity.revokeUser(app.scope.userId);
      apps.delete(app.scope.workspaceId);
      await app.close();
    },
    isReady,
  );
  const stopJobs = startMaintenanceJobs(isReady, {
    'Workspace membership check': maintenance.discover,
    'Slack delivery': maintenance.slack,
    'Team session cleanup': () => team?.sweep(),
    'Collaboration maintenance': maintenance.collaboration,
  });
  return {
    server,
    identity,
    isReady,
    apps,
    lab: {
      async reconcile() {
        for (const scope of await tenancy.listWorkspaces()) {
          const app = await workspace(scope);
          await app.lab.reconcile();
          try {
            await tenancy.assertMembership(scope);
          } catch {
            apps.delete(scope.workspaceId);
            await app.close();
          }
        }
      },
    },
    activate() {
      if (closing || tenancy.failure || tenancy.closed)
        throw new Error('Runtime cannot become ready');
      for (const app of apps.values()) app.activate();
      accepting = true;
    },
    close() {
      if (closePromise !== undefined) return closePromise;
      closing = true;
      accepting = false;
      maintenance.close();
      const pendingJobs = stopJobs();
      closePromise = (async () => {
        const failures: unknown[] = [];
        const settle = async (work: Promise<unknown>[]) => {
          for (const result of await Promise.allSettled(work))
            if (result.status === 'rejected') failures.push(result.reason as unknown);
        };
        try {
          // Stop every opened workspace before waiting on a slow sweep or another opener.
          const closingApps = [...apps.values()].map((app) =>
            Promise.resolve().then(() => app.close()),
          );
          await settle([
            Promise.resolve().then(() => identity.close()),
            pendingJobs,
            ...closingApps,
          ]);
          await settle([...opening.values()]);
          await settle([...apps.values()].map((app) => Promise.resolve().then(() => app.close())));
        } finally {
          apps.clear();
          await settle([
            Promise.resolve().then(async () => {
              server.closeAllConnections();
              await new Promise<void>((resolve) => server.close(() => resolve()));
            }),
          ]);
        }
        if (failures.length) throw new AggregateError(failures, 'Tenant runtime shutdown failed');
      })();
      return closePromise;
    },
  };
}
