import type { CredentialOptions, Credentials } from './workload-identity.ts';
import { createFederatedCredentials } from './workload-identity.ts';

export function createOpenAICredentials({
  env = process.env,
  fetch,
  readToken,
  now,
}: CredentialOptions & { mode?: string } = {}): Credentials {
  const target = {
    identity_provider_id: env.OPENAI_IDENTITY_PROVIDER_ID,
    service_account_id: env.OPENAI_SERVICE_ACCOUNT_ID,
  };
  return createFederatedCredentials({
    tokenFile: env.OPENAI_IDENTITY_TOKEN_FILE!,
    endpoint: 'https://auth.openai.com/oauth/token',
    fetch,
    readToken,
    now,
    payload: (subject_token) => ({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      subject_token,
      ...target,
    }),
  });
}
