import { withoutVaultIdentity } from './vault/environment.ts';
import { spawn } from 'node:child_process';
import { record } from '../shared/contracts/validation.ts';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { ensureLocalPostgres } from '../scripts/local-postgres.ts';
import { createGateway } from './hosted/gateway.ts';
import { withoutConnectorCredentials } from './connections/providers.ts';
import type { ChildProcess } from 'child_process';

if (process.env.RENDER_OKTA_CLIENT_ID)
  throw new Error(
    'Render Okta requires npm run start:hosted behind the Render authentication proxy. The local launcher cannot provide that proxy.',
  );

const port = Number(process.env.PORT) || 4320;
const apiPort = Number(process.env.API_PORT) || 4321;
const frontendPort = Number(process.env.FRONTEND_PORT) || 4322;
const production = process.argv.includes('--production');
const workflowPort = Number(process.env.WORKFLOW_PORT) || 8125;
if (process.env.MULTI_USER === 'true' && (!process.env.DATABASE_URL || process.env.APP_PASSWORD))
  throw new Error(
    'Private workspaces require an explicit runtime DATABASE_URL and no APP_PASSWORD.',
  );
const oidcKeys =
  process.env.MULTI_USER === 'true'
    ? ['OIDC_ISSUER', 'OIDC_CLIENT_ID']
    : ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_ALLOWED_SUBJECT'];
if (oidcKeys.some((key) => process.env[key]) && !oidcKeys.every((key) => process.env[key]))
  throw new Error(
    'Configure all OIDC fields together; partial OIDC configuration cannot fall back to password sign-in.',
  );
for (const name of ['BRIDGE_SECRET', 'RENDER_API_KEY', 'RENDER_WORKSPACE_ID'])
  if (!process.env[name]) throw new Error(`Set ${name} in .env or your shell first`);
if (!process.env.OIDC_ISSUER && !process.env.APP_PASSWORD)
  throw new Error('Configure OIDC_ISSUER or the legacy local APP_PASSWORD.');

// Check local ports before starting any process. Never reuse or stop another app.
for (const value of [port, apiPort, frontendPort, workflowPort]) {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(value, '127.0.0.1', resolve);
  });
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

if (!process.env.DATABASE_URL) process.env.DATABASE_URL = await ensureLocalPostgres();
const children: ChildProcess[] = [];
let stopping = false;
let gateway: ReturnType<typeof createGateway> | undefined;
async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  if (gateway) {
    gateway.closeAllConnections();
    gateway.close();
  }
  // Relay first: it terminates owned sandboxes while Workflow and tunnel are alive.
  for (const child of [...children].reverse()) {
    if (child.exitCode !== null) continue;
    child.kill('SIGTERM');
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      once(child, 'exit'),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.error(
            'Local process did not exit in time. Check .state for sandbox cleanup IDs.',
          );
          child.kill('SIGKILL');
          resolve();
        }, 20_000);
      }),
    ]);
    clearTimeout(timer);
  }
  process.exit(code);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

function launch(
  command: string,
  args: readonly string[],
  options: import('node:child_process').SpawnOptions = {},
) {
  const child = spawn(command, args, { stdio: 'inherit', ...options });
  children.push(child);
  child.on('error', (error) => {
    console.error(`${command}: ${error.message}`);
    void shutdown(1);
  });
  child.on('exit', (code) => {
    if (!stopping) {
      console.error(`${command} exited (${code})`);
      void shutdown(1);
    }
  });
  return child;
}

try {
  const tunnelEnv = withoutVaultIdentity(withoutConnectorCredentials(process.env));
  for (const name of [
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
    'GEMINI_API_KEY',
    'BRAVE_SEARCH_API_KEY',
    'RENDER_API_KEY',
    'RENDER_WORKFLOW_API_KEY',
    'APP_PASSWORD',
    'BRIDGE_SECRET',
    'DATABASE_URL',
    'RESULT_DATABASE_URL',
  ])
    delete tunnelEnv[name];
  const tunnel = launch(
    'ngrok',
    ['http', `http://127.0.0.1:${apiPort}`, '--log', 'stdout', '--log-format', 'json'],
    { stdio: ['ignore', 'pipe', 'inherit'], env: tunnelEnv },
  );
  const publicUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Tunnel did not start within 30 seconds')),
      30_000,
    );
    let buffer = '';
    tunnel.stdout!.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const item = record(JSON.parse(line) as unknown);
          if (
            item.msg === 'started tunnel' &&
            typeof item.url === 'string' &&
            item.url.startsWith('https://')
          ) {
            clearTimeout(timer);
            resolve(item.url);
          }
          if (item.lvl === 'error' && typeof item.msg === 'string') console.error(item.msg);
        } catch {
          /* Ignore non-JSON tunnel output. */
        }
      }
    });
    tunnel.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    API_PORT: String(apiPort),
    PUBLIC_URL: publicUrl,
    RELAY_URL: `http://127.0.0.1:${apiPort}`,
    RENDER_USE_LOCAL_DEV: 'true',
    RENDER_LOCAL_DEV_URL: `http://127.0.0.1:${workflowPort}`,
    WORKFLOW_SLUG: '',
    COOKIE_SECURE: 'false',
  };
  // Explicit empty env file prevents the CLI from replacing this tunnel URL with a stale .env value.
  launch(
    'render',
    [
      'workflows',
      'dev',
      '--env-file',
      '/dev/null',
      '--port',
      String(workflowPort),
      '--',
      'node',
      'src/workflows.ts',
    ],
    { env: withoutVaultIdentity(withoutConnectorCredentials(env)) },
  );
  launch(process.execPath, ['src/server.ts'], { env });
  const frontendEnv: NodeJS.ProcessEnv = {
    ...withoutVaultIdentity(withoutConnectorCredentials(process.env)),
    PORT: String(frontendPort),
    HOST: '127.0.0.1',
    API_PORT: String(apiPort),
  };
  for (const key of [
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
    'GEMINI_API_KEY',
    'BRAVE_SEARCH_API_KEY',
    'RENDER_API_KEY',
    'RENDER_WORKFLOW_API_KEY',
    'APP_PASSWORD',
    'BRIDGE_SECRET',
    'DATABASE_URL',
    'RESULT_DATABASE_URL',
  ])
    delete frontendEnv[key];
  launch(
    process.execPath,
    production
      ? ['.output/server/index.mjs']
      : ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(frontendPort)],
    { env: frontendEnv },
  );
  const deadline = Date.now() + 60000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${frontendPort}/healthz`, {
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (!ready) throw new Error('The frontend did not become healthy within 60 seconds');
  gateway = createGateway({
    ready: () => !stopping,
    runtimePort: () => apiPort,
    frontendPort: () => frontendPort,
    frontendWebSocket: !production,
  });
  gateway.listen(port, '127.0.0.1');
  await once(gateway, 'listening');
  console.log(
    `Open ${process.env.APP_URL || `http://127.0.0.1:${port}`}. ${process.env.OIDC_ISSUER ? 'Continue with your configured identity provider.' : 'Sign in with APP_PASSWORD from .env.'}`,
  );
  console.log(
    'Ctrl+C stops this relay, terminates its desktops, and closes the Workflow runner and tunnel.',
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  await shutdown(1);
}
