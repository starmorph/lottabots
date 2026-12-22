import { record, isInteger } from '../../shared/contracts/validation.ts';
export type Authorization = { userId: string; workspaceId: string; authorizationVersion: number };
import { createHmac } from 'node:crypto';

// This context is server-generated workflow metadata, never a browser selector.
export function tenantContext(input: unknown): Authorization {
  const value = record(input);
  if (
    typeof value.workspaceId !== 'string' ||
    typeof value.userId !== 'string' ||
    !/^ws_[a-f0-9-]{36}$/.test(value.workspaceId || '') ||
    !/^usr_[a-f0-9-]{36}$/.test(value.userId || '') ||
    !isInteger(value.authorizationVersion) ||
    value.authorizationVersion < 0
  )
    throw new Error('Invalid workspace authorization');
  return {
    userId: value.userId,
    workspaceId: value.workspaceId,
    authorizationVersion: value.authorizationVersion,
  };
}
export function workspaceSecret(secret: string, scope: unknown) {
  const { userId, workspaceId, authorizationVersion } = tenantContext(scope);
  return createHmac('sha256', secret)
    .update(JSON.stringify(['render-bots-workspace-v1', workspaceId, userId, authorizationVersion]))
    .digest('hex');
}
export const workspacePrefix = (scope: unknown) =>
  `/workspaces/${tenantContext(scope).workspaceId}`;
