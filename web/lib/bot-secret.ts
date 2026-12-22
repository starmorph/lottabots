import { encryptSubmission } from './encrypt-submission.ts';
import type { SessionScope } from './session-scope.ts';

export async function protectBotSecret(
  scope: Pick<SessionScope, 'json' | 'assertActive'>,
  path: string,
  action: string,
  metadata: Record<string, unknown>,
  value: string,
) {
  if (!value || Object.hasOwn(metadata, 'value') || !['save', 'create', 'update'].includes(action))
    throw Error('Invalid secret submission.');
  const challenge = await scope.json<unknown>(path + '/challenge', { action, ...metadata });
  scope.assertActive();
  const encrypted = await encryptSubmission(value, challenge, 'bot-secret+jwe');
  scope.assertActive();
  return { ...metadata, encrypted };
}
