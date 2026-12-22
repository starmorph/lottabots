import { providerVault } from '../vault/cipher.ts';
import type { CredentialOptions } from './workload-identity.ts';
import { createAnthropicCredentials } from './anthropic.ts';
import { createOpenAICredentials } from './openai.ts';

const federationKeys = [
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_SERVICE_ACCOUNT_ID',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
];
const federationSignals = [
  ...federationKeys,
  'ANTHROPIC_WORKSPACE_ID',
  'ANTHROPIC_IDENTITY_TOKEN',
  'ANTHROPIC_PROFILE',
];

// Configuration checks never open credential files or exchange tokens. The
// runtime can check readiness without receiving the credentials themselves.
export function validateModelAuthConfig(env = process.env) {
  const provider = env.MODEL_PROVIDER || 'anthropic';
  if (provider === 'openai') {
    if (env.MODEL_AUTH_MODE && env.MODEL_AUTH_MODE !== 'workload-identity')
      throw new Error('OpenAI requires workload identity; API-key fallback is disabled.');
    if (
      [
        'OPENAI_IDENTITY_PROVIDER_ID',
        'OPENAI_SERVICE_ACCOUNT_ID',
        'OPENAI_IDENTITY_TOKEN_FILE',
      ].some((key) => !env[key]?.trim())
    )
      throw new Error('Model workload identity configuration is incomplete.');
    if (env.OPENAI_IDENTITY_TOKEN !== undefined || env.OPENAI_AUTH_TOKEN !== undefined)
      throw new Error('Model workload identity requires the platform-managed identity token file.');
    return { provider, mode: 'workload-identity' };
  }
  if (provider === 'gemini') {
    if (env.MODEL_AUTH_MODE && env.MODEL_AUTH_MODE !== 'api-key')
      throw new Error('Gemini currently requires API-key authentication');
    if (!env.GEMINI_API_KEY?.trim() && !env.BOT_VAULT_WORKER_SECRET_ID)
      throw new Error('Gemini requires GEMINI_API_KEY on the trusted worker');
    return { provider, mode: 'api-key' };
  }
  if (provider === 'openrouter') {
    if (env.MODEL_AUTH_MODE && env.MODEL_AUTH_MODE !== 'api-key')
      throw new Error('OpenRouter currently requires API-key authentication.');
    if (!env.OPENROUTER_API_KEY?.trim() && !env.BOT_VAULT_WORKER_SECRET_ID)
      throw new Error(
        'OpenRouter authentication requires OPENROUTER_API_KEY on the trusted worker.',
      );
    return { provider, mode: 'api-key' };
  }
  if (provider !== 'anthropic') throw new Error('Unsupported MODEL_PROVIDER.');
  const hosted = env.RENDER === 'true';
  const federation = federationSignals.some((key) => env[key] !== undefined);
  const mode = env.MODEL_AUTH_MODE || (hosted || federation ? 'workload-identity' : 'api-key');
  if (!['workload-identity', 'api-key'].includes(mode)) throw new Error('Invalid MODEL_AUTH_MODE.');
  if (mode === 'api-key') {
    if (federation) throw new Error('Workload identity is required; API-key fallback is disabled.');
    if (!env.ANTHROPIC_API_KEY?.trim())
      throw new Error('Anthropic API-key authentication requires ANTHROPIC_API_KEY.');
  } else {
    if (federationKeys.some((key) => !env[key]?.trim()))
      throw new Error('Model workload identity configuration is incomplete.');
    if (
      env.ANTHROPIC_IDENTITY_TOKEN !== undefined ||
      env.ANTHROPIC_PROFILE !== undefined ||
      env.ANTHROPIC_AUTH_TOKEN !== undefined
    )
      throw new Error('Model workload identity requires the platform-managed identity token file.');
  }
  return { provider, mode };
}

export function modelAuthConfigured(env = process.env) {
  try {
    validateModelAuthConfig(env);
    return true;
  } catch {
    return false;
  }
}

// Provider-neutral transport seam: getHeaders() and invalidate() keep secrets
// inside the trusted model transport. New providers supply their own adapter.
export function createModelCredentials({
  env = process.env,
  fetch,
  readToken,
  now,
}: CredentialOptions = {}) {
  const { provider, mode } = validateModelAuthConfig(env);
  if (provider === 'openrouter' || provider === 'gemini') {
    const vault = providerVault('worker', env);
    if (env.BOT_VAULT_WORKER_SECRET_ID && !vault) throw Error('Incomplete vault configuration');
    const getHeaders = async (): Promise<Record<string, string>> => {
      const key = (await vault?.read(provider)) ?? env[provider.toUpperCase() + '_API_KEY']?.trim();
      if (!key) throw new MissingProviderKey();
      return provider === 'gemini' ? { 'x-goog-api-key': key } : { Authorization: 'Bearer ' + key };
    };
    return { getHeaders, invalidate() {} };
  }
  if (provider === 'openai') return createOpenAICredentials({ env, fetch, readToken, now });
  return createAnthropicCredentials({ env, mode, fetch, readToken, now });
}

export class MissingProviderKey extends Error {}
