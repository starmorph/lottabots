import { readResponseJson } from '../http/response-body.ts';
import type { CredentialOptions, Credentials } from './workload-identity.ts';
import { createFederatedCredentials } from './workload-identity.ts';

export function createAnthropicCredentials({
  env = process.env,
  mode,
  fetch,
  readToken,
  now,
}: CredentialOptions & { mode?: string } = {}): Credentials {
  if (mode === 'api-key') {
    const apiKey = env.ANTHROPIC_API_KEY!;
    return { getHeaders: async () => ({ 'x-api-key': apiKey }), invalidate() {} };
  }
  const target = {
    federation_rule_id: env.ANTHROPIC_FEDERATION_RULE_ID,
    organization_id: env.ANTHROPIC_ORGANIZATION_ID,
    service_account_id: env.ANTHROPIC_SERVICE_ACCOUNT_ID,
    ...(env.ANTHROPIC_WORKSPACE_ID ? { workspace_id: env.ANTHROPIC_WORKSPACE_ID } : {}),
  };
  return createFederatedCredentials({
    tokenFile: env.ANTHROPIC_IDENTITY_TOKEN_FILE!,
    endpoint: 'https://api.anthropic.com/v1/oauth/token',
    fetch,
    readToken,
    now,
    payload: (assertion) => ({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
      ...target,
    }),
  });
}

export function createAnthropicMessagesClient({
  credentials,
  fetch: request = globalThis.fetch,
}: {
  credentials: Credentials;
  fetch?: typeof globalThis.fetch;
}) {
  return async function messages(body: unknown): Promise<unknown> {
    const auth = await credentials.getHeaders();
    let response;
    try {
      response = await request('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(90_000),
        headers: {
          'Content-Type': 'application/json',
          ...auth,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'computer-use-2025-11-24',
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error('Claude API request failed; its outcome may be unknown.');
    }
    if (!response.ok) {
      if (response.status === 401) credentials.invalidate();
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `Claude API returned HTTP ${response.status}; check model access, authentication, and quota`,
      );
    }
    try {
      return await readResponseJson(response, 8_000_000);
    } catch {
      throw new Error('Claude API returned an invalid response.');
    }
  };
}
