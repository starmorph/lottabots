import { createHash } from 'node:crypto';
import type { Store } from '../store.ts';
import { record } from '../../shared/contracts/validation.ts';

export type FileMetadata = {
  path: string;
  mime: string;
  bytes: number;
  version: string;
  updatedAt: number;
  sha256?: string;
};
export type StoredFileMetadata = FileMetadata & { objectStorage?: unknown };
export type StoredFileRow = { path: string; json: StoredFileMetadata; content: Buffer };
type Context = Pick<Store, 'artifactObjects' | 'workspaceId'>;

export function fileChecksum(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function fileKey(store: Context, botId: string, file: FileMetadata) {
  const scope = fileChecksum(
    Buffer.from(JSON.stringify([store.workspaceId ?? null, botId, file.path])),
  );
  return `working-files/${scope}/${file.version}/${file.sha256}`;
}

/** Keep private provider references out of every file/tool projection. */
export function fileMetadata(file: FileMetadata): FileMetadata {
  return {
    path: file.path,
    mime: file.mime,
    bytes: file.bytes,
    version: file.version,
    updatedAt: file.updatedAt,
    ...(file.sha256 === undefined ? {} : { sha256: file.sha256 }),
  };
}

function verify(file: FileMetadata, bytes: Buffer) {
  if (
    bytes.length !== file.bytes ||
    (file.sha256 !== undefined && fileChecksum(bytes) !== file.sha256)
  )
    throw new Error('Working file integrity check failed');
  return bytes;
}

export function assertFileLocation(store: Context, botId: string, file: StoredFileMetadata) {
  const ref = record(file.objectStorage);
  if (
    !store.artifactObjects ||
    !/^[a-f0-9]{64}$/.test(file.sha256 ?? '') ||
    ref.location !== store.artifactObjects.location ||
    ref.key !== fileKey(store, botId, file)
  )
    throw new Error('Working file object storage configuration does not match its saved location');
  return { objects: store.artifactObjects, key: fileKey(store, botId, file) };
}

export async function readFileContent(store: Context, botId: string, row: StoredFileRow) {
  if (row.json.objectStorage == null) return verify(row.json, row.content);
  const { objects, key } = assertFileLocation(store, botId, row.json);
  return verify(row.json, await objects.get(key));
}

export async function storeFileContent(
  store: Context,
  botId: string,
  file: FileMetadata,
  bytes: Buffer,
) {
  const json = { ...fileMetadata(file), sha256: fileChecksum(bytes) };
  const objects = store.artifactObjects;
  if (!objects) return { json, content: bytes };
  const key = fileKey(store, botId, json);
  await objects.put(key, bytes, file.mime);
  verify(json, await objects.get(key));
  // Never delete after rollback or an uncertain COMMIT. The object may be committed.
  return {
    json: { ...json, objectStorage: { location: objects.location, key } },
    content: Buffer.alloc(0),
  };
}
