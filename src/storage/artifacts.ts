import { createHash, randomUUID } from 'node:crypto';
import { record } from '../../shared/contracts/validation.ts';
import type { Store } from '../store.ts';
import { text } from '../store.ts';
import { objectKey, verifyArtifactBytes } from './artifact-objects.ts';
type Context = Pick<
  Store,
  'artifact' | 'transaction' | 'query' | 'artifactObjects' | 'workspaceId'
>;

export type RemovedArtifacts = {
  removedIds: string[];
  /** Private object keys to delete only after the removal commits. */
  objectKeys: string[];
};

/** Removes a library file with every version of it and their content previews.
 * Removing a document preview alone only detaches it from its document. Files
 * still attached to unfinished tasks or active routines are kept. */
export async function removeArtifact(this: Context, id: string): Promise<RemovedArtifacts> {
  return this.transaction(async () => {
    const target = await this.artifact(text(id, 'Artifact ID', 120));
    const parents = await this.query<{ id: string }>(
      "SELECT id FROM artifacts WHERE json->>'previewArtifactId'=$1 FOR UPDATE",
      [target.id],
    );
    let ids = [target.id];
    if (!parents.length) {
      const root = target.seriesId ?? target.id;
      const versions = await this.query<{ id: string; preview: string | null }>(
        "SELECT id,json->>'previewArtifactId' AS preview FROM artifacts WHERE coalesce(json->>'seriesId',id)=$1 FOR UPDATE",
        [root],
      );
      ids = versions.map((row) => row.id);
      const previews = versions.flatMap((row) => (row.preview ? [row.preview] : []));
      if (previews.length) {
        // A preview shared with a document outside this file stays in the library.
        const shared = await this.query<{ preview: string }>(
          "SELECT DISTINCT json->>'previewArtifactId' AS preview FROM artifacts WHERE json->>'previewArtifactId'=ANY($1::text[]) AND NOT id=ANY($2::text[])",
          [previews, ids],
        );
        const kept = new Set(shared.map((row) => row.preview));
        ids.push(...previews.filter((preview) => !kept.has(preview)));
      }
    }
    const [task] = await this.query<{ id: string }>(
      "SELECT id FROM tasks WHERE json->>'status' IN ('queued','dispatching','running') AND json->'artifactIds' ?| $1::text[] LIMIT 1",
      [ids],
    );
    if (task)
      throw new Error(`${target.name} is attached to unfinished work. Try again when it finishes.`);
    const [routine] = await this.query<{ name: string }>(
      "SELECT json->>'name' AS name FROM routines WHERE json->>'deletedAt' IS NULL AND json->'artifactIds' ?| $1::text[] LIMIT 1",
      [ids],
    );
    if (routine)
      throw new Error(
        `The ${routine.name} routine uses ${target.name}. Remove it from the routine first.`,
      );
    if (parents.length)
      await this.query(
        "UPDATE artifacts SET json=json-'previewArtifactId' WHERE json->>'previewArtifactId'=$1",
        [target.id],
      );
    const removed = await this.query<{ id: string; object_storage: unknown }>(
      "DELETE FROM artifacts WHERE id=ANY($1::text[]) RETURNING id,json->'objectStorage' AS object_storage",
      [ids],
    );
    const objectKeys = removed.flatMap(({ object_storage }) => {
      const reference = record(object_storage);
      return this.artifactObjects &&
        reference.location === this.artifactObjects.location &&
        typeof reference.key === 'string'
        ? [reference.key]
        : [];
    });
    return { removedIds: removed.map((row) => row.id), objectKeys };
  });
}
export async function validateArtifactIds(this: Context, ids: unknown = []): Promise<string[]> {
  if (
    !Array.isArray(ids) ||
    ids.length > 8 ||
    !ids.every((id: unknown): id is string => typeof id === 'string')
  )
    throw new Error('Attach up to 8 artifact IDs');
  return Promise.all([...new Set(ids)].map(async (id) => (await this.artifact(id)).id));
}
export async function saveArtifact(
  this: Context,
  {
    name,
    content,
    mime = 'text/plain',
    botId = null,
    taskId = null,
    description = '',
    replacesArtifactId,
  }: {
    name: string;
    content: string | Buffer;
    mime?: string;
    botId?: string | null;
    taskId?: string | null;
    description?: string;
    replacesArtifactId?: string;
  },
) {
  return this.transaction(async () => {
    name = text(name, 'Filename', 120);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._ -]*$/.test(name) || name.includes('..'))
      throw new Error('Use a simple filename without paths');
    const bytes = Buffer.isBuffer(content)
      ? content
      : Buffer.from(text(content, 'Artifact content', 300000));
    if (!bytes.length || bytes.length > 4_000_000)
      throw new Error('Artifact must contain 1 byte to 4 MB');
    if (
      ![
        'text/plain',
        'text/markdown',
        'text/csv',
        'application/json',
        'image/jpeg',
        'image/png',
        'application/pdf',
        'application/octet-stream',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ].includes(mime)
    )
      mime = 'application/octet-stream';
    const [total] = await this.query<{ bytes: string }>(
      "SELECT coalesce(sum((json->>'bytes')::bigint),0) AS bytes FROM artifacts",
    );
    if (Number(total.bytes) + bytes.length > 100_000_000)
      throw new Error('Shared artifact storage reached its 100 MB limit');
    let revision: { seriesId: string; version: number; replacesArtifactId: string } | undefined;
    if (replacesArtifactId !== undefined) {
      const previous = await this.artifact(text(replacesArtifactId, 'Previous artifact ID', 120));
      if (previous.botId !== botId || previous.mime !== mime)
        throw new Error('A revision must belong to the same bot and file format');
      const seriesId = previous.seriesId ?? previous.id;
      await this.query('SELECT id FROM artifacts WHERE id=$1 FOR UPDATE', [seriesId]);
      const [latest] = await this.query<{ version: number }>(
        "SELECT coalesce(max(coalesce((json->>'version')::int,1)),1) AS version FROM artifacts WHERE coalesce(json->>'seriesId',id)=$1",
        [seriesId],
      );
      revision = { seriesId, version: latest.version + 1, replacesArtifactId: previous.id };
    }
    const row = {
      id: randomUUID(),
      ...revision,
      name,
      mime,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      createdAt: Date.now(),
      botId,
      taskId,
      description: String(description).slice(0, 1000),
    };
    let objectStorage: { location: string; key: string } | undefined;
    if (this.artifactObjects) {
      objectStorage = {
        location: this.artifactObjects.location,
        key: objectKey(row, this.workspaceId),
      };
      await this.artifactObjects.put(objectStorage.key, bytes, mime);
      verifyArtifactBytes(row, await this.artifactObjects.get(objectStorage.key));
      // Never delete on transaction failure: COMMIT may have succeeded. A failed
      // transaction can leave an unreferenced private object for operator cleanup.
    }
    await this.query('INSERT INTO artifacts(id,created_at,json,content) VALUES ($1,$2,$3,$4)', [
      row.id,
      row.createdAt,
      { ...row, ...(objectStorage ? { objectStorage } : {}) },
      objectStorage ? Buffer.alloc(0) : bytes,
    ]);
    return row;
  });
}
