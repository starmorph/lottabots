import { encryptSubmission } from './encrypt-submission.ts';

export function encryptProviderKey(key: string, challenge: unknown) {
  return encryptSubmission(key, challenge, 'provider-key+jwe');
}
