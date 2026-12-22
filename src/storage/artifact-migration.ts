import type { Store } from '../store.ts';
import { objectKey, verifyArtifactBytes } from './artifact-objects.ts';

/** Explicit operator action; old files remain readable without running this. */
export async function migrateArtifactBytes(
  store: Store,
  id: string,
): Promise<'migrated' | 'already-external'> {
  const objects = store.artifactObjects;
  if (!objects) throw new Error('Configure artifact object storage before migrating');
  return store.transaction(async () => {
    const [row] = await store.query<{ reference: unknown }>(
      "SELECT json->'objectStorage' AS reference FROM artifacts WHERE id=$1 FOR UPDATE",
      [id],
    );
    if (!row) throw new Error('Artifact not found');
    const artifact = await store.artifact(id, true);
    verifyArtifactBytes(artifact, artifact.content);
    if (row.reference != null) return 'already-external';
    const key = objectKey(artifact, store.workspaceId);
    await objects.put(key, artifact.content, artifact.mime);
    verifyArtifactBytes(artifact, await objects.get(key));
    await store.query(
      "UPDATE artifacts SET json=jsonb_set(json,'{objectStorage}',$2::jsonb),content=$3 WHERE id=$1",
      [id, { location: objects.location, key }, Buffer.alloc(0)],
    );
    return 'migrated';
  });
}
