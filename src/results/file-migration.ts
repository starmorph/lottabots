import type { Store } from '../store.ts';
import { parseResultPayload } from '../../shared/contracts/result-outbox.ts';
import { record } from '../../shared/contracts/validation.ts';
import { loadResult } from './storage.ts';
import { resultHash, uploadResultFileBundle } from './file-objects.ts';

/** Administrator-only maintenance with all writers stopped. Original receipts remain valid. */
export async function migrateResultFiles(
  store: Store,
  id: string,
): Promise<'migrated' | 'already-external' | 'no-files'> {
  const objects = store.artifactObjects;
  if (!objects) throw new Error('Configure object storage before migrating result files');
  return store.transaction(async () => {
    const [row] = await store.query<{
      payload: string | null;
      digest: string | null;
      identity: unknown;
    }>('SELECT payload,digest,identity FROM result_outbox WHERE id=$1 FOR UPDATE', [id]);
    if (!row?.payload || !row.digest) throw new Error('Completed result not found');
    // Validate the persisted digest, workspace, reference and bytes before migrating or skipping.
    const saved = await loadResult(store, id);
    if (!saved) throw new Error('Completed result not found');
    if (record(row.identity).fileStorage !== undefined) return 'already-external';
    const { files, outputs, skills, ...output } = parseResultPayload(saved.result);
    if (files === undefined && outputs === undefined && skills === undefined) return 'no-files';
    // Preserve exact original JSON bytes (including whitespace/order) so its old digest
    // and any in-flight receipt remain valid. Full output also stays in the DB envelope.
    const fileBundle = await uploadResultFileBundle(
      objects,
      id,
      store.workspaceId,
      Buffer.from(row.payload),
    );
    const payload = JSON.stringify({ ...output, fileBundle });
    await store.query(
      "UPDATE result_outbox SET payload=$2,identity=jsonb_set(identity,'{fileStorage}',$3::jsonb) WHERE id=$1",
      [
        id,
        payload,
        {
          version: 2,
          location: objects.location,
          legacyDigest: row.digest,
          envelopeDigest: resultHash(payload),
        },
      ],
    );
    return 'migrated';
  });
}
