import { createHash } from 'node:crypto';
import { Render } from '@renderinc/sdk';
import type { ArtifactRecord } from '../../shared/contracts/entities.ts';
import { record } from '../../shared/contracts/validation.ts';

/** Private server-side storage. References never appear in artifact contracts. */
export interface ArtifactObjects {
  location: string;
  put(key: string, bytes: Buffer, mime: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

/** Preserve only the HTTP status. SDK errors can include credentials in signed URLs. */
export class ArtifactStorageError extends Error {
  readonly httpStatus: number | undefined;
  constructor(message: string, error: unknown) {
    super(message);
    const status = record(error).statusCode;
    this.httpStatus =
      typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
        ? status
        : undefined;
  }
}

export function artifactObjectsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ArtifactObjects | undefined {
  const provider = env.ARTIFACT_STORAGE;
  if (!provider || provider === 'postgres') return undefined;
  if (provider !== 'render') throw new Error('Unsupported ARTIFACT_STORAGE provider');
  const ownerId = env.ARTIFACT_RENDER_WORKSPACE_ID;
  const region = env.ARTIFACT_RENDER_REGION;
  const namespace = env.ARTIFACT_STORAGE_NAMESPACE;
  const token = env.ARTIFACT_RENDER_API_KEY;
  if (!ownerId?.startsWith('tea-') || !/^tea-[a-z0-9]+$/.test(ownerId))
    throw new Error('Set ARTIFACT_RENDER_WORKSPACE_ID to the storage workspace');
  if (!region || !['oregon', 'ohio', 'virginia', 'frankfurt', 'singapore'].includes(region))
    throw new Error('Set ARTIFACT_RENDER_REGION');
  if (!namespace || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(namespace))
    throw new Error('Set a stable, unique ARTIFACT_STORAGE_NAMESPACE for this installation');
  if (!token) throw new Error('Set ARTIFACT_RENDER_API_KEY on the trusted host');
  // Explicit scope: the hosting workspace and sandbox workspace may differ.
  const objects = new Render({ token, useLocalDev: false }).experimental.storage.objects.scoped({
    ownerId: `tea-${ownerId.slice(4)}`,
    region,
  });
  return {
    location: `render:${ownerId}:${region}:${namespace}`,
    async put(key, bytes, mime) {
      try {
        await objects.put({ key: `${namespace}/${key}`, data: bytes, contentType: mime });
      } catch (error) {
        throw new ArtifactStorageError(
          'Artifact storage upload failed; the operation was not retried',
          error,
        );
      }
    },
    async get(key) {
      try {
        return (await objects.get({ key: `${namespace}/${key}` })).data;
      } catch (error) {
        throw new ArtifactStorageError(
          'Artifact file is temporarily unavailable from object storage',
          error,
        );
      }
    },
    async delete(key) {
      try {
        await objects.delete({ key: `${namespace}/${key}` });
      } catch {
        throw new Error('Artifact storage cleanup failed; the operation was not retried');
      }
    },
  };
}

export function objectKey(artifact: Pick<ArtifactRecord, 'id' | 'sha256'>, workspaceId?: string) {
  const scope = createHash('sha256')
    .update(workspaceId ?? 'legacy')
    .digest('hex');
  return `artifacts/${scope}/${artifact.id}/${artifact.sha256}`;
}

export function verifyArtifactBytes(
  artifact: Pick<ArtifactRecord, 'bytes' | 'sha256'>,
  bytes: Buffer,
) {
  if (
    bytes.length !== artifact.bytes ||
    createHash('sha256').update(bytes).digest('hex') !== artifact.sha256
  )
    throw new Error('Artifact file integrity check failed');
  return bytes;
}

export async function readObject(
  objects: ArtifactObjects | undefined,
  reference: unknown,
  artifact: ArtifactRecord,
  workspaceId?: string,
) {
  const value = record(reference);
  if (
    !objects ||
    value.location !== objects.location ||
    value.key !== objectKey(artifact, workspaceId)
  )
    throw new Error('Artifact object storage configuration does not match its saved location');
  return verifyArtifactBytes(artifact, await objects.get(value.key));
}
