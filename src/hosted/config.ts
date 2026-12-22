import { privateDatabaseName } from '../installation/database-name.ts';
import { createWorkflowSetup, discoverWorkspace } from '../installation/workflow-setup.ts';
import { deploymentSettings } from '../installation/deployment.ts';
import { teamClient } from '../installation/client.ts';
import { slackConfig } from '../slack/config.ts';
import { deploymentModel } from '../providers/configuration.ts';
import { routinesEnabled } from '../routines/config.ts';
import { renderFailureConfig } from '../triggers/render-failure.ts';
const required = (env: NodeJS.ProcessEnv, key: string) => {
  const value = env[key]?.trim();
  if (!value) throw new Error(`Hosted startup requires ${key}`);
  return value;
};
const integer = (
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
) => {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid ${name}`);
  return n;
};
function origin(value: string | URL, name: string) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid ${name}`);
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  )
    throw new Error(`${name} must be a public HTTPS origin`);
  return url.origin;
}
export function hostedConfig(env = process.env) {
  const databaseSchema = env.DATABASE_SCHEMA || 'public';
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(databaseSchema)) throw new Error('Invalid DATABASE_SCHEMA');
  const host = env.TEAM_DATABASE_HOST;
  if (host && !/^dpg-[a-z0-9-]+$/.test(host)) throw Error('Invalid internal database host');
  const databaseUrl = host
    ? 'postgresql://bots_runtime:' +
      encodeURIComponent(required(env, 'RUNTIME_PASSWORD')) +
      '@' +
      host +
      ':5432/' +
      privateDatabaseName(env)
    : required(env, 'DATABASE_URL');
  if (!/^postgres(?:ql)?:\/\//.test(databaseUrl))
    throw new Error('DATABASE_URL must use PostgreSQL');
  const appUrl = origin(
      env.APP_URL?.trim() || env.RENDER_EXTERNAL_URL?.trim() || required(env, 'APP_URL'),
      'APP_URL',
    ),
    publicUrl = origin(env.PUBLIC_URL || appUrl, 'PUBLIC_URL');
  if (env.RENDER_USE_LOCAL_DEV === 'true' || env.RENDER_LOCAL_DEV_URL)
    throw new Error('Hosted startup cannot use local Workflows');
  if (env.COOKIE_SECURE && env.COOKIE_SECURE !== 'true')
    throw new Error('Hosted cookies must be secure');
  const bridgeSecret = required(env, 'BRIDGE_SECRET');
  if (bridgeSecret.length < 32) throw new Error('BRIDGE_SECRET requires at least 32 characters');
  const ownerControlsTasks = env.EXECUTION_ENABLED === 'owner';
  const pinnedProvider = env.MODEL_PROVIDER;
  const guided = ownerControlsTasks && env.GUIDED_TEAM_SETUP === 'true';
  if (
    env.EXECUTION_ENABLED &&
    !ownerControlsTasks &&
    !['true', 'false'].includes(env.EXECUTION_ENABLED)
  )
    throw new Error('EXECUTION_ENABLED must be true, false or owner');
  if (ownerControlsTasks) {
    if (env.TEAM_KEYS !== 'true' || !env.TEAM_SERVICE || env.MULTI_USER !== 'true')
      throw Error('Owner task controls require the private team service');
    required(env, 'RENDER_API_KEY');
    if (!guided) required(env, 'RENDER_WORKSPACE_ID');
  }
  if (
    env.DURABLE_RESULT_STORAGE_ENABLED &&
    !['true', 'false'].includes(env.DURABLE_RESULT_STORAGE_ENABLED)
  )
    throw new Error('DURABLE_RESULT_STORAGE_ENABLED must be true or false');
  const executionEnabled = !ownerControlsTasks && env.EXECUTION_ENABLED !== 'false';
  const workflowSlug =
    executionEnabled || ownerControlsTasks ? required(env, 'WORKFLOW_SLUG') : env.WORKFLOW_SLUG;
  if (env.MULTI_USER && !['true', 'false'].includes(env.MULTI_USER))
    throw new Error('MULTI_USER must be true or false');
  const multiUser = env.MULTI_USER === 'true';
  if (multiUser && env.APP_PASSWORD?.trim())
    throw new Error('MULTI_USER forbids APP_PASSWORD; use individual sign-in');
  const oidcKeys = ['OIDC_CLIENT_SECRET', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_ALLOWED_SUBJECT'];
  let auth;
  if (env.RENDER_OKTA_CLIENT_ID !== undefined || env.RENDER_OKTA_SELF_SERVICE !== undefined)
    throw new Error('Legacy proxy sign-in is unavailable. Configure OIDC instead.');
  if (env.TEAM_KEYS !== undefined && !['true', 'false'].includes(env.TEAM_KEYS))
    throw new Error('Invalid TEAM_KEYS');
  if (env.TEAM_KEYS === 'true') {
    if (!multiUser || oidcKeys.some((k) => env[k] !== undefined))
      throw new Error('Team keys require multi-user mode without OIDC');
    auth = { teamKeys: true };
  } else if (multiUser || oidcKeys.some((key) => env[key]?.trim())) {
    auth = {
      oidc: {
        issuer: required(env, 'OIDC_ISSUER'),
        clientId: required(env, 'OIDC_CLIENT_ID'),
        ...(env.OIDC_CLIENT_SECRET !== undefined
          ? { clientSecret: required(env, 'OIDC_CLIENT_SECRET') }
          : {}),
        ...(multiUser ? {} : { allowedSubject: required(env, 'OIDC_ALLOWED_SUBJECT') }),
        redirectUri: `${appUrl}/api/auth/callback`,
      },
    };
  } else {
    const password = required(env, 'APP_PASSWORD');
    if (password.length < 16) throw new Error('APP_PASSWORD requires at least 16 characters');
    auth = { password };
  }
  const port = integer(env.PORT, 10000, 1, 65535, 'PORT'),
    frontendPort = integer(env.HOSTED_FRONTEND_PORT, 4322, 1, 65535, 'HOSTED_FRONTEND_PORT');
  if (port === frontendPort) throw new Error('Frontend port must differ from PORT');
  if (env.HOSTED_OVERLAP_ENABLED === 'true')
    throw new Error(
      'Live deployment transfer was removed. Attach the deployment disk and set HOSTED_OVERLAP_ENABLED=false during maintenance.',
    );
  return {
    databaseUrl,
    guided: guided
      ? {
          legacyConfigured: Boolean(env.RENDER_WORKSPACE_ID && env.MODEL_PROVIDER),
          discover: () => discoverWorkspace(env),
          configure(input: unknown) {
            const settings = deploymentSettings(input);
            if (env.RENDER_WORKSPACE_ID && env.RENDER_WORKSPACE_ID !== settings.workspaceId)
              throw Error('Render workspace differs from the installation');
            if (pinnedProvider && pinnedProvider !== settings.provider)
              throw Error('Model provider differs from the installation');
            env.RENDER_WORKSPACE_ID = settings.workspaceId;
            env.MODEL_PROVIDER = settings.provider;
            const model = deploymentModel(env);
            return {
              modelProvider: model.provider,
              model: settings.model ?? model.model,
              modelDirectory: settings.directory,
              modelDirectories: settings.directories,
              workflowSetup: createWorkflowSetup(env, model.provider, fetch, !pinnedProvider),
            };
          },
        }
      : undefined,
    databaseSchema,
    workflowSlug,
    frontendPort,
    trustedProxyHops: integer(env.TRUSTED_PROXY_HOPS, 1, 0, 8, 'TRUSTED_PROXY_HOPS'),
    lockWaitMs:
      integer(env.HOSTED_LOCK_WAIT_SECONDS, 60, 1, 300, 'HOSTED_LOCK_WAIT_SECONDS') * 1000,
    app: {
      teamService:
        env.TEAM_SERVICE && env.TEAM_KEYS === 'true'
          ? teamClient(env.TEAM_SERVICE, required(env, 'TEAM_SECRET'))
          : undefined,
      modelProvider: deploymentModel(env).provider,
      model: deploymentModel(env).model,
      hosted: true,
      multiUser,
      managedReadiness: true,
      executionEnabled,
      ownerControlsTasks,
      workflowSetup: ownerControlsTasks
        ? createWorkflowSetup(env, deploymentModel(env).provider)
        : undefined,
      agentPrewarmEnabled: env.AGENT_PREWARM_ENABLED === 'true',
      durableResultStorage: env.DURABLE_RESULT_STORAGE_ENABLED === 'true',
      routinesEnabled: routinesEnabled(env),
      renderFailureWebhook: renderFailureConfig(env),
      slack: slackConfig(env),
      agentConfigured: executionEnabled && env.AGENT_CONFIGURED === 'true',
      port,
      appUrl,
      publicUrl,
      bridgeSecret,
      secureCookies: true,
      seconds: integer(env.SESSION_SECONDS, 1800, 300, 3600, 'SESSION_SECONDS'),
      ...auth,
    },
  };
}
/** Frontend receives no server/Workflow/identity/connector credentials. */
export function frontendEnvironment(
  config: ReturnType<typeof hostedConfig>,
  apiPort: number,
  env = process.env,
) {
  return {
    NODE_ENV: 'production',
    PATH: env.PATH || '',
    ...(env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS } : {}),
    HOST: '127.0.0.1',
    NITRO_HOST: '127.0.0.1',
    PORT: String(config.frontendPort),
    NITRO_PORT: String(config.frontendPort),
    API_PORT: String(apiPort),
  };
}
