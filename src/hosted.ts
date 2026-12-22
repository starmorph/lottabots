import { ownershipConflictMessage } from './hosted/ownership.ts';
import { firstRun } from './installation/http.ts';
import { listen, serverPort, launchFrontend, frontendReady } from './hosted/process.ts';
export { listen, launchFrontend, frontendReady } from './hosted/process.ts';
import type { TenancyStore } from './tenancy/store.ts';
import type { RuntimeConfig, RuntimeDeps, RuntimeHandle } from './runtime-types.ts';
export type HostedConfig = ReturnType<typeof hostedConfig>;
type FrontendHandle = { port: number; close: () => Promise<void> };
export type HostedOptions = {
  openStore?: (ownerId?: string) => Promise<Store | TenancyStore>;
  createApplication?: (
    config: RuntimeConfig,
    deps: RuntimeDeps,
    store: Store | TenancyStore,
  ) => Promise<RuntimeHandle>;
  startFrontend?: (
    config: HostedConfig,
    apiPort: number,
    onFailure: (error: Error) => void,
  ) => FrontendHandle;
  renderDeps: RuntimeDeps;
  onFatal?: (error: Error) => void;
  host?: string;
};
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Store } from './store.ts';
import { artifactObjectsFromEnv } from './storage/artifact-objects.ts';
import { createApp } from './server.ts';
import { hostedConfig } from './hosted/config.ts';
import { createGateway } from './hosted/gateway.ts';
import { randomBytes } from 'node:crypto';

export async function acquireStore<T>(
  open: () => Promise<T>,
  {
    signal,
    waitMs = 60000,
    pollMs = 1000,
  }: { signal: AbortSignal; waitMs?: number; pollMs?: number },
): Promise<T> {
  const deadline = Date.now() + waitMs;
  while (true) {
    signal.throwIfAborted();
    try {
      return await open();
    } catch (error) {
      // Only known, read-only lock contention is retryable. Migrations, connection
      // failures and uncertain SQL are not replayed by this launcher.
      if (!(error instanceof Error) || error.message !== ownershipConflictMessage) throw error;
      if (Date.now() >= deadline)
        throw new Error(
          'Relay ownership wait expired. Stop the previous instance before starting this deploy.',
        );
      await sleep(Math.min(pollMs, deadline - Date.now()), undefined, { signal });
    }
  }
}
/** No local tools or local DB fallback. Dependencies are injectable for offline tests. */
export async function startHosted(config: HostedConfig, options: HostedOptions) {
  const {
    openStore = async () =>
      config.app.multiUser
        ? (await import('./tenancy/store.ts')).TenancyStore.open(config.databaseUrl, {
            schema: config.databaseSchema,
            artifactObjects: artifactObjectsFromEnv(),
          })
        : Store.open(config.databaseUrl, {
            schema: config.databaseSchema,
            artifactObjects: artifactObjectsFromEnv(),
          }),
    createApplication = createApp,
    startFrontend = launchFrontend,
    renderDeps,
    onFatal = () => {},
    host = '0.0.0.0',
  } = options;
  const abort = new AbortController();
  let store: Store | TenancyStore | undefined,
    app: RuntimeHandle | undefined,
    frontend: FrontendHandle | undefined,
    ready = false,
    closing = false,
    closePromise: Promise<void> | undefined,
    monitor: NodeJS.Timeout | undefined,
    dependencyFailure: Error | undefined;
  let setup: ReturnType<typeof firstRun> | undefined;
  const healthy = () =>
    ready &&
    !closing &&
    !dependencyFailure &&
    (!!setup || !!app?.isReady()) &&
    !store?.failure &&
    !store?.closed;
  const fatal = (error: Error) => {
    if (dependencyFailure || closing) return;
    dependencyFailure = error;
    ready = false;
    onFatal(error);
  };
  const gatewayClientSecret = randomBytes(32).toString('hex');
  const gateway = createGateway({
    ready: healthy,
    runtimePort: () => serverPort(setup ?? app!.server),
    installing: () => !!setup,
    frontendPort: () => frontend!.port,
    clientSecret: gatewayClientSecret,
    trustedProxyHops: config.trustedProxyHops,
  });
  await listen(gateway, config.app.port, host);
  gateway.on('error', fatal);
  const boot = (async () => {
    const service = config.app.teamService;
    if (service) {
      let status = await service({ action: 'status' });
      abort.signal.throwIfAborted();
      if (status.installed !== true) {
        if (status.installed !== false || config.app.executionEnabled || !config.app.multiUser)
          throw Error('Fresh setup requires disabled execution');
        const installed = Promise.withResolvers<void>();
        const guided = config.guided
          ? { workspaceId: await config.guided.discover().catch(() => undefined) }
          : undefined;
        abort.signal.throwIfAborted();
        setup = firstRun(
          service,
          config.app.appUrl,
          config.app.modelProvider,
          gatewayClientSecret,
          installed.resolve,
          guided,
        );
        const apiPort = await listen(setup, 0);
        abort.signal.throwIfAborted();
        frontend = startFrontend(config, apiPort, fatal);
        await frontendReady(frontend.port, abort.signal);
        abort.signal.throwIfAborted();
        ready = true;
        const stop = () => installed.resolve();
        abort.signal.addEventListener('abort', stop, { once: true });
        await installed.promise;
        abort.signal.removeEventListener('abort', stop);
        ready = false;
        setup.closeAllConnections();
        setup.close();
        setup = undefined;
        abort.signal.throwIfAborted();
        await frontend.close();
        frontend = undefined;
        if (config.guided) status = await service({ action: 'status' });
      }
      if (config.guided && status.deployment != null)
        Object.assign(config.app, config.guided.configure(status.deployment));
      else if (config.guided && !config.guided.legacyConfigured)
        throw Error('Existing installations must retain the web workspace ID and provider');
    }
    store = await acquireStore(openStore, { signal: abort.signal, waitMs: config.lockWaitMs });
    abort.signal.throwIfAborted();
    app = await createApplication({ ...config.app, gatewayClientSecret }, renderDeps, store);
    abort.signal.throwIfAborted();
    await app.lab.reconcile();
    abort.signal.throwIfAborted();
    const apiPort = await listen(app.server, 0);
    frontend = startFrontend(config, apiPort, fatal);
    await frontendReady(frontend.port, abort.signal);
    abort.signal.throwIfAborted();
    if (dependencyFailure) throw dependencyFailure;
    app.activate();
    ready = true;
    monitor = setInterval(() => {
      if (store!.failure || store!.closed) fatal(new Error('Database ownership connection lost'));
    }, 500);
    monitor.unref();
  })();
  // Caller handles startup failures and shutdown; don't log credentials in errors.
  void boot.catch(() => {});
  return {
    server: gateway,
    ready: boot,
    isReady: healthy,
    close() {
      if (closePromise !== undefined) return closePromise;
      closing = true;
      ready = false;
      abort.abort();
      clearInterval(monitor);
      closePromise = (async () => {
        gateway.closeAllConnections();
        const stopped = new Promise<void>((resolve) => gateway.close(() => resolve()));
        await boot.catch(() => {});
        setup?.close();
        setup?.closeAllConnections();
        try {
          await app?.close();
        } finally {
          try {
            await frontend?.close();
          } finally {
            await store?.close();
            await stopped;
          }
        }
      })();
      return closePromise;
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.BOTS_SETUP === 'true') {
    if (process.env.EXECUTION_ENABLED !== 'false' || process.env.MULTI_USER !== 'true')
      throw new Error('Setup requires disabled execution and multi-user mode');
    const { setupServer } = await import('./hosted/setup.ts');
    const server = setupServer();
    await listen(server, Number(process.env.PORT || 10000), '0.0.0.0');
    process.once('SIGTERM', () => {
      server.close();
      server.closeAllConnections();
    });
  } else {
    let hosted: Awaited<ReturnType<typeof startHosted>> | undefined,
      stopping = false;
    const shutdown = async (code = 0) => {
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(() => {
        console.error(
          'Hosted shutdown deadline reached; persisted sandbox IDs and TTL require reconciliation.',
        );
        process.exit(1);
      }, 25000);
      try {
        await hosted?.close();
      } catch {
        code = 1;
      } finally {
        clearTimeout(deadline);
        process.exit(code);
      }
    };
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
    try {
      const config = hostedConfig();
      const { dispatch, sandboxClient, workflowStatus } = await import('./render.ts');
      hosted = await startHosted(config, {
        renderDeps: {
          dispatch,
          workflowStatus,
          terminate: (id: string) => sandboxClient().terminate(id),
        },
        onFatal: () => {
          console.error('Hosted dependency failed; stopping without replay.');
          void shutdown(1);
        },
      });
      await hosted.ready;
      console.log(`LottaBots ready on 0.0.0.0:${config.app.port}`);
    } catch {
      console.error(
        'Hosted startup failed. Check required configuration, database ownership and frontend build; no operation was automatically replayed.',
      );
      await shutdown(1);
    }
  }
}
