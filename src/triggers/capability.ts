import { createHmac } from 'node:crypto';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import { tenantContext } from '../tenancy/capability.ts';
import { equal } from '../session.ts';

export type TriggerCapability = {
  version: 1;
  triggerId: string;
  nonce: string;
  expiresAt: number;
  scope?: Authorization;
};
export function readTriggerCapability(token: string): TriggerCapability {
  if (token.length > 2000 || token.split('.').length !== 2)
    throw new Error('Invalid webhook authorization');
  const value: unknown = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.triggerId !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(value.triggerId) ||
    typeof value.nonce !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.nonce) ||
    typeof value.expiresAt !== 'number' ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= Date.now()
  )
    throw new Error('Invalid or expired webhook authorization');
  return {
    version: 1,
    triggerId: value.triggerId,
    nonce: value.nonce,
    expiresAt: value.expiresAt,
    ...(value.scope === undefined ? {} : { scope: tenantContext(value.scope) }),
  };
}
export function signTriggerCapability(value: TriggerCapability, secret: string): string {
  const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(`render-bots-webhook-v1:${payload}`)
    .digest('base64url');
  return `${payload}.${signature}`;
}
export function verifyTriggerCapability(token: string, secret: string) {
  const value = readTriggerCapability(token);
  const payload = token.split('.')[0];
  if (
    !equal(
      token.split('.')[1],
      createHmac('sha256', secret).update(`render-bots-webhook-v1:${payload}`).digest('base64url'),
    )
  )
    throw new Error('Invalid webhook authorization');
  return value;
}
