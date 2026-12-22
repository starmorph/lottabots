import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { record } from '../../shared/contracts/validation.ts';
import { ArtifactStorageError, type ArtifactObjects } from '../storage/artifact-objects.ts';
import {
  encodeResult,
  parseResultPayload,
  RESULT_BYTES_LIMIT,
  type ResultPayload,
  type ResultReservation,
} from '../../shared/contracts/result-outbox.ts';
import {
  parseResultFileEnvelope,
  type ResultFileEnvelope,
  type ResultFileReference,
} from '../../shared/contracts/result-files.ts';

export const resultHash = (bytes: string | Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
export function resultFileKey(id: string, workspaceId: string | undefined, sha256: string) {
  return `result-files/${resultHash(JSON.stringify(workspaceId ?? null))}/${id}/${sha256}`;
}
export function requireResultObjects(reservation: ResultReservation, objects?: ArtifactObjects) {
  if (reservation.version !== 2 || !objects || objects.location !== reservation.fileStorageLocation)
    throw new Error('Result object storage configuration does not match its reservation');
  return objects;
}
async function readUploadedResult(
  objects: ArtifactObjects,
  key: string,
  resultId: string,
  wait: (ms: number) => Promise<unknown>,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await objects.get(key);
    } catch (error) {
      if (!(error instanceof ArtifactStorageError) || error.httpStatus !== 429 || attempt >= 3)
        throw error;
      // The SDK drops Retry-After. The hosted Objects read limit resets at the minute boundary.
      const delayMs = 61_000 - (Date.now() % 60_000);
      console.warn(
        JSON.stringify({
          event: 'result-storage-read-retry',
          resultId,
          httpStatus: 429,
          attempt,
          delayMs,
        }),
      );
      await wait(delayMs);
    }
  }
}

export async function uploadResultFileBundle(
  objects: ArtifactObjects,
  id: string,
  workspaceId: string | undefined,
  bytes: Buffer,
  wait: (ms: number) => Promise<unknown> = sleep,
): Promise<ResultFileReference> {
  const sha256 = resultHash(bytes),
    key = resultFileKey(id, workspaceId, sha256);
  let operation: 'put' | 'get' = 'put';
  try {
    await objects.put(key, bytes, 'application/json');
    operation = 'get';
    const saved = await readUploadedResult(objects, key, id, wait);
    if (saved.length !== bytes.length || resultHash(saved) !== sha256) throw new Error('Integrity');
  } catch (error) {
    if (error instanceof ArtifactStorageError) {
      console.warn(
        JSON.stringify({
          event: 'result-storage-failed',
          resultId: id,
          operation,
          httpStatus: error.httpStatus,
        }),
      );
      throw error;
    }
    throw new Error('Result file upload could not be verified');
  }
  return { version: 1, location: objects.location, key, bytes: bytes.length, sha256 };
}
/** Test the trusted host's write/read access before releasing execution. No capability is stored. */
export async function probeResultObjects(
  reservation: ResultReservation,
  objects?: ArtifactObjects,
) {
  await uploadResultFileBundle(
    requireResultObjects(reservation, objects),
    reservation.id,
    reservation.workspaceId,
    Buffer.from('{"probe":"result-files-v1"}'),
  );
}
export async function externalizeResult(
  reservation: ResultReservation,
  result: unknown,
  objects?: ArtifactObjects,
): Promise<string> {
  const backend = requireResultObjects(reservation, objects);
  const parsed = parseResultPayload(JSON.parse(encodeResult(result)) as unknown);
  const { files, outputs, skills, ...output } = parsed;
  const hasFiles = files !== undefined || outputs !== undefined || skills !== undefined;
  const fileBundle = hasFiles
    ? await uploadResultFileBundle(
        backend,
        reservation.id,
        reservation.workspaceId,
        Buffer.from(encodeResult({ files, outputs, skills })),
      )
    : null;
  const envelope: ResultFileEnvelope = { ...output, fileBundle };
  const encoded = JSON.stringify(envelope);
  if (Buffer.byteLength(encoded) > RESULT_BYTES_LIMIT)
    throw new Error('Result payload exceeds storage limit');
  return encoded;
}
export async function readResultFileBundle(
  id: string,
  workspaceId: string | undefined,
  location: string,
  reference: ResultFileReference,
  objects?: ArtifactObjects,
): Promise<Buffer> {
  if (
    !objects ||
    objects.location !== location ||
    reference.location !== location ||
    reference.key !== resultFileKey(id, workspaceId, reference.sha256)
  )
    throw new Error('Result object storage configuration does not match its saved location');
  let bytes: Buffer;
  try {
    bytes = await objects.get(reference.key);
  } catch {
    throw new Error('Saved result files are temporarily unavailable');
  }
  if (bytes.length !== reference.bytes || resultHash(bytes) !== reference.sha256)
    throw new Error('Saved result file integrity check failed');
  return bytes;
}
export async function hydrateResultFiles(
  id: string,
  workspaceId: string | undefined,
  location: string,
  value: unknown,
  objects?: ArtifactObjects,
  includeFiles = true,
  legacyDigest?: string,
): Promise<ResultPayload> {
  const { fileBundle, ...output } = parseResultFileEnvelope(value);
  // Even output-only reads validate the reference's pinned scope, without requiring storage availability.
  if (
    fileBundle &&
    (fileBundle.location !== location ||
      fileBundle.key !== resultFileKey(id, workspaceId, fileBundle.sha256))
  )
    throw new Error('Saved result file scope mismatch');
  if (legacyDigest && (!fileBundle || fileBundle.sha256 !== legacyDigest))
    throw new Error('Migrated result digest mismatch');
  if (!fileBundle || !includeFiles) return output;
  const bytes = await readResultFileBundle(id, workspaceId, location, fileBundle, objects);
  const files = parseResultPayload(JSON.parse(bytes.toString('utf8')) as unknown);
  if (legacyDigest) {
    const { files: _files, outputs: _outputs, skills: _skills, ...originalOutput } = files;
    if (encodeResult(originalOutput) !== encodeResult(output))
      throw new Error('Migrated result output mismatch');
    return files;
  }
  if (Object.keys(files).some((key) => !['files', 'outputs', 'skills'].includes(key)))
    throw new Error('Invalid saved result file bundle');
  return parseResultPayload(JSON.parse(encodeResult({ ...output, ...files })) as unknown);
}

/** Private reservation metadata is owned by the coordinator, never by the writer role. */
export function resultFileStoragePin(value: unknown) {
  if (value === undefined) return undefined;
  const pin = record(value);
  if (
    pin.version !== 2 ||
    typeof pin.location !== 'string' ||
    !pin.location ||
    pin.location.length > 512 ||
    Object.keys(pin).some(
      (key) => !['version', 'location', 'legacyDigest', 'envelopeDigest'].includes(key),
    )
  )
    throw new Error('Invalid saved result storage reservation');
  if (pin.legacyDigest === undefined && pin.envelopeDigest === undefined)
    return { location: pin.location };
  if (
    typeof pin.legacyDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(pin.legacyDigest) ||
    typeof pin.envelopeDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(pin.envelopeDigest)
  )
    throw new Error('Invalid migrated result storage reservation');
  return {
    location: pin.location,
    legacyDigest: pin.legacyDigest,
    envelopeDigest: pin.envelopeDigest,
  };
}
