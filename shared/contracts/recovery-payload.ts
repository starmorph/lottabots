import type { Authorization } from './entities.ts';
import { isRecord } from './validation.ts';

export const RECOVERY_PAYLOAD_BYTES_LIMIT = 16_000_000;
export type RecoveryPayloadPhase = 'begin' | 'complete' | 'checkpoint';
export type RecoveryPayloadIdentity = {
  taskId: string;
  attemptId: string;
  executionId: string;
  authorization?: Authorization;
};
export type RecoveryPayloadMetadata = {
  digest: string;
  bytes: number;
  payloadPhase: RecoveryPayloadPhase;
};
export function recoveryPayloadPhase(value: unknown): RecoveryPayloadPhase {
  if (value !== 'begin' && value !== 'complete' && value !== 'checkpoint')
    throw new Error('Invalid recovery payload phase');
  return value;
}
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0');
export function parseRecoveryPayloadIdentity(value: unknown): RecoveryPayloadIdentity {
  if (!isRecord(value) || !text(value.taskId) || !text(value.attemptId) || !text(value.executionId))
    throw new Error('Invalid recovery payload identity');
  let authorization: Authorization | undefined;
  if (value.authorization !== undefined) {
    const scope = value.authorization;
    if (
      !isRecord(scope) ||
      !text(scope.userId) ||
      !text(scope.workspaceId) ||
      typeof scope.authorizationVersion !== 'number' ||
      !Number.isSafeInteger(scope.authorizationVersion) ||
      scope.authorizationVersion < 0
    )
      throw new Error('Invalid recovery payload authorization');
    authorization = {
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      authorizationVersion: scope.authorizationVersion,
    };
  }
  return {
    taskId: value.taskId,
    attemptId: value.attemptId,
    executionId: value.executionId,
    ...(authorization ? { authorization } : {}),
  };
}
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
function canonical(value: unknown, parents: Set<object>, depth: number): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || depth > 64 || parents.has(value))
    throw new Error('Invalid recovery JSON payload');
  // Provider SDK replay messages carry Date timestamps. Match their JSON wire
  // representation without invoking arbitrary objects' toJSON methods.
  if (value instanceof Date && Number.isFinite(Date.prototype.getTime.call(value)))
    return Date.prototype.toISOString.call(value);
  parents.add(value);
  try {
    if (Array.isArray(value))
      return value.map((entry: unknown) => canonical(entry, parents, depth + 1));
    const prototype: unknown = Object.getPrototypeOf(value);
    if (!isRecord(value) || (prototype !== Object.prototype && prototype !== null))
      throw new Error('Invalid recovery JSON payload');
    const result: { [key: string]: Json } = Object.create(null) as { [key: string]: Json };
    for (const key of Object.keys(value).sort())
      if (value[key] !== undefined) result[key] = canonical(value[key], parents, depth + 1);
    return result;
  } finally {
    parents.delete(value);
  }
}
/** Full journal messages stay on the private database path, never in reservation HTTP bodies. */
export function encodeRecoveryPayload(value: unknown): string {
  if (!isRecord(value)) throw new Error('Invalid recovery payload');
  recoveryPayloadPhase(value.phase);
  const encoded = JSON.stringify(canonical(value, new Set(), 0));
  if (new TextEncoder().encode(encoded).byteLength > RECOVERY_PAYLOAD_BYTES_LIMIT)
    throw new Error('Recovery payload exceeds storage limit');
  return encoded;
}
