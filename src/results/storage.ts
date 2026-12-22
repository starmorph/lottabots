import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Store } from '../store.ts';
import { record } from '../../shared/contracts/validation.ts';
import { hydrateResultFiles, resultFileStoragePin } from './file-objects.ts';
import {
  parseResultIdentity,
  parseResultPayload,
  RESULT_BYTES_LIMIT,
  type ResultIdentity,
  type ResultPayload,
  type ResultReference,
  type ResultReservation,
} from '../../shared/contracts/result-outbox.ts';

export type StoredResult = ResultReference & {
  identity: ResultIdentity;
  result: ResultPayload;
  deliveredAt: number | null;
  readyAt: number;
};
export async function reserveResult(
  store: Store,
  input: ResultIdentity,
): Promise<ResultReservation> {
  const identity = parseResultIdentity(input);
  if (store.workspaceId !== identity.authorization?.workspaceId)
    throw new Error('Result workspace identity mismatch');
  const fileStorage = store.artifactObjects
    ? { version: 2, location: store.artifactObjects.location }
    : undefined;
  const id = randomUUID(),
    token = randomBytes(32).toString('hex');
  await store.query(
    'INSERT INTO result_outbox(id,task_id,identity,token_hash) VALUES($1,$2,$3,$4)',
    [
      id,
      identity.taskId,
      { ...identity, ...(fileStorage ? { fileStorage } : {}) },
      createHash('sha256').update(token).digest('hex'),
    ],
  );
  return {
    version: fileStorage ? 2 : 1,
    ...(fileStorage ? { fileStorageLocation: fileStorage.location } : {}),
    outputCaptureVersion: 1,
    id,
    token,
    ...(store.workspaceId ? { workspaceId: store.workspaceId } : {}),
  };
}
export async function loadResult(
  store: Store,
  id: string,
  { includeFiles = true } = {},
): Promise<StoredResult | null> {
  const [row] = await store.query<{
    id: string;
    identity: unknown;
    payload: string | null;
    digest: string | null;
    delivered_at: Date | null;
    ready_at: Date | null;
  }>('SELECT id,identity,payload,digest,delivered_at,ready_at FROM result_outbox WHERE id=$1', [
    id,
  ]);
  if (!row || row.payload === null || row.digest === null) return null;
  const pin = resultFileStoragePin(record(row.identity).fileStorage);
  if (pin?.legacyDigest && pin.legacyDigest !== row.digest)
    throw new Error('Migrated result digest mismatch');
  if (
    Buffer.byteLength(row.payload) > RESULT_BYTES_LIMIT ||
    createHash('sha256').update(row.payload).digest('hex') !== (pin?.envelopeDigest ?? row.digest)
  )
    throw new Error('Stored result integrity check failed');
  const identity = parseResultIdentity(row.identity);
  if (store.workspaceId !== identity.authorization?.workspaceId)
    throw new Error('Stored result workspace mismatch');
  const parsed: unknown = JSON.parse(row.payload);
  let result: ResultPayload;
  if (pin === undefined) result = parseResultPayload(parsed);
  else {
    result = await hydrateResultFiles(
      row.id,
      store.workspaceId,
      pin.location,
      parsed,
      store.artifactObjects,
      includeFiles,
      pin.legacyDigest,
    );
  }
  return {
    id: row.id,
    identity,
    result,
    digest: row.digest,
    deliveredAt: row.delivered_at?.getTime() ?? null,
    readyAt: row.ready_at?.getTime() ?? 0,
  };
}
export async function markResultDelivered(store: Store, id: string): Promise<void> {
  await store.query(
    'UPDATE result_outbox SET delivered_at=COALESCE(delivered_at,clock_timestamp()) WHERE id=$1 AND digest IS NOT NULL',
    [id],
  );
}
export async function pendingResults(
  store: Store,
  limit = 25,
  afterId?: string,
): Promise<ResultReference[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid result scan limit');
  return store.query<ResultReference>(
    'SELECT id,digest FROM result_outbox WHERE digest IS NOT NULL AND delivered_at IS NULL AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $1',
    [limit, afterId ?? null],
  );
}
