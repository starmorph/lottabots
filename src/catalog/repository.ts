import type { CatalogRevision, CatalogSummary } from '../../shared/contracts/workspace-catalog.ts';
import type { Store } from '../store.ts';
import { recoveryHash } from '../recovery/service.ts';
import { text } from '../store.ts';

export async function catalogList(store: Store): Promise<CatalogSummary[]> {
  const rows = await store.query<{ json: CatalogRevision }>(
    'SELECT DISTINCT ON (id) json FROM workspace_catalog ORDER BY id,revision DESC LIMIT 500',
  );
  return rows.map(({ json: { id, kind, revision, label, description, published, createdAt } }) => ({
    id,
    kind,
    revision,
    label,
    description,
    published,
    createdAt,
  }));
}
export async function catalogRead(store: Store, id: string, version?: number) {
  const [row] = await store.query<{ json: CatalogRevision }>(
    'SELECT json FROM workspace_catalog WHERE id=$1 AND ($2::integer IS NULL OR revision=$2) ORDER BY revision DESC LIMIT 1',
    [id, version ?? null],
  );
  if (!row) throw new Error('Library item not found');
  return row.json;
}
export async function catalogWrite(store: Store, item: CatalogRevision, expectedRevision: number) {
  const [latest] = await store.query<{ revision: number }>(
    'SELECT revision FROM workspace_catalog WHERE id=$1 ORDER BY revision DESC LIMIT 1',
    [item.id],
  );
  if ((latest?.revision ?? 0) !== expectedRevision)
    throw new Error('Library item changed. Read its current revision first.');
  if (item.revision !== expectedRevision + 1) throw new Error('Invalid library revision');
  if (!latest && (await catalogList(store)).length >= 500) throw new Error('Library is full');
  await store.query('INSERT INTO workspace_catalog(id,revision,kind,json) VALUES ($1,$2,$3,$4)', [
    item.id,
    item.revision,
    item.kind,
    item,
  ]);
  return item;
}
/** A mutation and its replay receipt commit together; callers supply current authorization. */
export async function workspaceOperation<T>(
  store: Store,
  requestId: string,
  input: unknown,
  botId: string | null,
  work: () => Promise<T>,
): Promise<T> {
  text(requestId, 'Request ID', 250);
  return store.transaction(async () => {
    const fingerprint = recoveryHash(input);
    const [previous] = await store.query<{ json: { fingerprint: string; result: T } }>(
      'SELECT json FROM workspace_operations WHERE id=$1',
      [requestId],
    );
    if (previous) {
      if (previous.json.fingerprint !== fingerprint) throw new Error('Request ID input changed');
      return previous.json.result;
    }
    const result = await work();
    await store.query('INSERT INTO workspace_operations(id,bot_id,json) VALUES ($1,$2,$3)', [
      requestId,
      botId,
      { fingerprint, result },
    ]);
    return result;
  });
}
