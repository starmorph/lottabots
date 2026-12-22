import type { Store } from '../store.ts';
import { readFileContent, storeFileContent, type StoredFileRow } from './working-file-objects.ts';

/** Explicit administrator operation; preserves versions used by in-flight edits. */
export async function migrateWorkingFileBytes(
  store: Store,
  botId: string,
  path: string,
): Promise<'migrated' | 'already-external'> {
  if (!store.artifactObjects) throw new Error('Configure object storage before migrating');
  return store.transaction(async () => {
    await store.bot(botId);
    const [row] = await store.query<StoredFileRow>(
      'SELECT path,json,content FROM bot_files WHERE bot_id=$1 AND path=$2 FOR UPDATE',
      [botId, path],
    );
    if (!row) throw new Error('Working file not found');
    const content = await readFileContent(store, botId, row);
    if (row.json.objectStorage != null) return 'already-external';
    const saved = await storeFileContent(store, botId, row.json, content);
    await store.query('UPDATE bot_files SET json=$3,content=$4 WHERE bot_id=$1 AND path=$2', [
      botId,
      path,
      saved.json,
      saved.content,
    ]);
    return 'migrated';
  });
}
