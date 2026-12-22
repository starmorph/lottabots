import { slackConfig } from '../slack/config.ts';
import { modelAuthConfigured } from '../providers/credentials.ts';
import { routinesEnabled } from '../routines/config.ts';
import { renderFailureConfig } from '../triggers/render-failure.ts';
import type { RuntimeConfig } from '../runtime-types.ts';
import { createApp } from '../server.ts';
import { Store } from '../store.ts';
import { artifactObjectsFromEnv } from '../storage/artifact-objects.ts';
export async function startRuntime() {
  if (process.env.EXECUTION_ENABLED === 'owner')
    throw Error('Owner task controls require the hosted entrypoint');
  if (process.env.RENDER_OKTA_CLIENT_ID)
    throw new Error(
      'Render Okta requires the hosted entrypoint behind the Render authentication proxy. Use npm run start:hosted.',
    );
  const { dispatch, sandboxClient, workflowStatus } = await import('../render.ts');
  const multiUser = process.env.MULTI_USER === 'true';
  if (multiUser && process.env.APP_PASSWORD) throw new Error('MULTI_USER forbids APP_PASSWORD');
  if (multiUser && !process.env.DATABASE_URL)
    throw new Error('MULTI_USER requires an explicit runtime DATABASE_URL');
  const oidcKeys = multiUser
    ? ['OIDC_ISSUER', 'OIDC_CLIENT_ID']
    : ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_ALLOWED_SUBJECT'];
  if (oidcKeys.some((key) => process.env[key]) && !oidcKeys.every((key) => process.env[key]))
    throw new Error(
      'Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_ALLOWED_SUBJECT together. Partial OIDC configuration cannot fall back to password sign-in.',
    );
  if (
    (!process.env.OIDC_ISSUER && (process.env.APP_PASSWORD?.length || 0) < 16) ||
    (process.env.BRIDGE_SECRET?.length || 0) < 32
  )
    throw new Error(
      'Configure OIDC or APP_PASSWORD (16+ chars), and BRIDGE_SECRET (32+ chars) in .env',
    );
  const config: RuntimeConfig = {
    managedReadiness: true,
    routinesEnabled: routinesEnabled(),
    renderFailureWebhook: renderFailureConfig(process.env),
    slack: slackConfig(process.env),
    executionEnabled: process.env.EXECUTION_ENABLED !== 'false',
    agentPrewarmEnabled: process.env.AGENT_PREWARM_ENABLED === 'true',
    durableResultStorage: process.env.DURABLE_RESULT_STORAGE_ENABLED === 'true',
    multiUser,
    password: multiUser ? undefined : process.env.APP_PASSWORD,
    bridgeSecret: process.env.BRIDGE_SECRET!,
    port: Number(process.env.PORT) || 4320,
    publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
    secureCookies: process.env.COOKIE_SECURE === 'true',
    seconds: Math.min(3600, Math.max(300, Number(process.env.SESSION_SECONDS) || 1800)),
    agentConfigured: modelAuthConfigured() || process.env.AGENT_CONFIGURED === 'true',
  };
  config.appUrl = (process.env.APP_URL || `http://127.0.0.1:${config.port}`).replace(/\/$/, '');
  if (process.env.OIDC_ISSUER)
    config.oidc = {
      issuer: process.env.OIDC_ISSUER,
      clientId: process.env.OIDC_CLIENT_ID!,
      ...(multiUser ? {} : { allowedSubject: process.env.OIDC_ALLOWED_SUBJECT }),
      redirectUri: `${config.appUrl}/api/auth/callback`,
    };
  const { localDatabaseUrl } = await import('../../scripts/local-postgres.ts');
  const artifactObjects = artifactObjectsFromEnv();
  const store = multiUser
    ? await (
        await import('../tenancy/store.ts')
      ).TenancyStore.open(process.env.DATABASE_URL!, {
        schema: process.env.DATABASE_SCHEMA || 'public',
        artifactObjects,
      })
    : await Store.open(process.env.DATABASE_URL || localDatabaseUrl(), {
        schema: process.env.DATABASE_SCHEMA || 'public',
        artifactObjects,
      });
  const app = await createApp(
    config,
    { dispatch, workflowStatus, terminate: (id) => sandboxClient().terminate(id) },
    store,
  );
  // Reconcile only persisted sandbox IDs owned by this project before accepting new work.
  await app.lab.reconcile();
  app.activate();
  app.server.listen(
    Number(process.env.API_PORT) || config.port,
    process.env.HOST || '127.0.0.1',
    () =>
      console.log(
        `Bot runtime listening on http://${process.env.HOST || '127.0.0.1'}:${Number(process.env.API_PORT) || config.port}`,
      ),
  );
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await app.close();
    await store.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => {
    void shutdown();
  });
  process.on('SIGINT', () => {
    void shutdown();
  });
}
