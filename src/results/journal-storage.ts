import { createHash } from 'node:crypto';
import type { Store } from '../store.ts';
import {
  parseResultReservation,
  type ResultReservation,
} from '../../shared/contracts/result-outbox.ts';
import {
  encodeRecoveryPayload,
  parseRecoveryPayloadIdentity,
  recoveryPayloadPhase,
  RECOVERY_PAYLOAD_BYTES_LIMIT,
  type RecoveryPayloadIdentity,
  type RecoveryPayloadMetadata,
} from '../../shared/contracts/recovery-payload.ts';
import { isRecord } from '../../shared/contracts/validation.ts';

export const RECOVERY_PAYLOAD_ROWS_LIMIT = 2048;
export const RECOVERY_PAYLOAD_TASK_BYTES_LIMIT = 256_000_000;
export async function reserveRecoveryPayload(
  store: Store,
  input: RecoveryPayloadIdentity,
  rawReservation: ResultReservation,
  metadata: RecoveryPayloadMetadata,
): Promise<ResultReservation> {
  const identity = parseRecoveryPayloadIdentity(input),
    reservation = parseResultReservation(rawReservation);
  if (
    identity.authorization?.workspaceId !== store.workspaceId ||
    (reservation.workspaceId !== undefined && reservation.workspaceId !== store.workspaceId)
  )
    throw new Error('Recovery payload workspace mismatch');
  if (
    !/^[a-f0-9]{64}$/.test(metadata.digest) ||
    !Number.isSafeInteger(metadata.bytes) ||
    metadata.bytes < 1 ||
    metadata.bytes > RECOVERY_PAYLOAD_BYTES_LIMIT
  )
    throw new Error('Invalid recovery payload metadata');
  const phase = recoveryPayloadPhase(metadata.payloadPhase);
  const tokenHash = createHash('sha256').update(reservation.token).digest('hex');
  await store.transaction(async () => {
    const [existing] = await store.query<{ matches: boolean }>(
      `SELECT
      task_id=$2 AND identity=$3::jsonb AND token_hash=$4 AND digest=$5 AND payload_bytes=$6 AND payload_phase=$7 AS matches
      FROM recovery_payloads WHERE id=$1`,
      [
        reservation.id,
        identity.taskId,
        identity,
        tokenHash,
        metadata.digest,
        metadata.bytes,
        phase,
      ],
    );
    if (existing) {
      if (!existing.matches) throw new Error('Recovery payload reservation changed');
      return;
    }
    const [used] = await store.query<{ rows: number; bytes: number }>(
      'SELECT count(*)::integer AS rows,COALESCE(sum(payload_bytes),0)::float8 AS bytes FROM recovery_payloads WHERE task_id=$1',
      [identity.taskId],
    );
    if (
      used.rows >= RECOVERY_PAYLOAD_ROWS_LIMIT ||
      used.bytes + metadata.bytes > RECOVERY_PAYLOAD_TASK_BYTES_LIMIT
    )
      throw new Error('Recovery payload task storage limit reached');
    await store.query(
      'INSERT INTO recovery_payloads(id,task_id,identity,token_hash,digest,payload_bytes,payload_phase) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [
        reservation.id,
        identity.taskId,
        identity,
        tokenHash,
        metadata.digest,
        metadata.bytes,
        phase,
      ],
    );
  });
  return {
    version: 1,
    id: reservation.id,
    token: reservation.token,
    ...(store.workspaceId ? { workspaceId: store.workspaceId } : {}),
  };
}
export async function loadRecoveryPayload(
  store: Store,
  id: string,
): Promise<{
  id: string;
  identity: RecoveryPayloadIdentity;
  payload: Record<string, unknown>;
  digest: string;
  appliedAt: number | null;
} | null> {
  const [row] = await store.query<{
    id: string;
    identity: unknown;
    payload: string | null;
    digest: string;
    payload_bytes: number;
    payload_phase: string;
    applied_at: Date | null;
  }>(
    'SELECT id,identity,payload,digest,payload_bytes,payload_phase,applied_at FROM recovery_payloads WHERE id=$1',
    [id],
  );
  if (!row || row.payload === null) return null;
  if (
    Buffer.byteLength(row.payload) !== row.payload_bytes ||
    row.payload_bytes > RECOVERY_PAYLOAD_BYTES_LIMIT ||
    createHash('sha256').update(row.payload).digest('hex') !== row.digest
  )
    throw new Error('Stored recovery payload integrity check failed');
  const identity = parseRecoveryPayloadIdentity(row.identity);
  if (identity.authorization?.workspaceId !== store.workspaceId)
    throw new Error('Stored recovery payload workspace mismatch');
  const payload: unknown = JSON.parse(row.payload);
  if (
    !isRecord(payload) ||
    payload.phase !== row.payload_phase ||
    encodeRecoveryPayload(payload) !== row.payload
  )
    throw new Error('Stored recovery payload is not canonical');
  return {
    id: row.id,
    identity,
    payload,
    digest: row.digest,
    appliedAt: row.applied_at?.getTime() ?? null,
  };
}
export async function markRecoveryPayloadApplied(store: Store, id: string): Promise<void> {
  await store.query(
    'UPDATE recovery_payloads SET applied_at=COALESCE(applied_at,clock_timestamp()) WHERE id=$1 AND payload IS NOT NULL',
    [id],
  );
}

/** A coordinator may deliver saved confirmations; pending begin never authorizes execution here. */
export async function pendingRecoveryPayloads(
  store: Store,
  limit = 25,
  afterId?: string,
): Promise<{ id: string; digest: string }[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid recovery payload scan limit');
  return store.query<{ id: string; digest: string }>(
    "SELECT id,digest FROM recovery_payloads WHERE payload IS NOT NULL AND applied_at IS NULL AND payload_phase IN ('complete','checkpoint') AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $1",
    [limit, afterId ?? null],
  );
}
