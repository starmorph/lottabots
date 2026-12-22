import { Store } from '../src/store.ts';
import { TenancyStore } from '../src/tenancy/store.ts';
import { artifactObjectsFromEnv } from '../src/storage/artifact-objects.ts';
import { migrateResultFiles } from '../src/results/file-migration.ts';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const workspaceId = args
  .find((arg) => arg.startsWith('--workspace-id='))
  ?.slice('--workspace-id='.length);
if (args.some((arg) => arg !== '--apply' && !arg.startsWith('--workspace-id=')))
  throw new Error('Usage: migrate-result-files.ts [--workspace-id=ID] [--apply]');
const artifactObjects = artifactObjectsFromEnv();
if (!artifactObjects) throw new Error('Set ARTIFACT_STORAGE=render and configure object storage');
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL explicitly');
if (process.env.MULTI_USER === 'true' && !workspaceId)
  throw new Error('Tenant migration requires an explicit --workspace-id');
if (process.env.MULTI_USER !== 'true' && workspaceId)
  throw new Error('Set MULTI_USER=true for tenant storage');
// The normal coordinator lock prevents concurrent migration and serving.
const options = { schema: process.env.DATABASE_SCHEMA || 'public', artifactObjects };
const owner = workspaceId
  ? await TenancyStore.open(process.env.DATABASE_URL, options)
  : await Store.open(process.env.DATABASE_URL, options);
try {
  const store = owner instanceof TenancyStore ? owner.scopedStore(workspaceId!) : owner;
  const rows = await store.query<{ id: string }>(
    'SELECT id FROM result_outbox WHERE digest IS NOT NULL ORDER BY id',
  );
  if (!apply) console.log(JSON.stringify({ mode: 'dry-run', results: rows.length }));
  else {
    const counts = { migrated: 0, 'already-external': 0, 'no-files': 0 };
    for (const row of rows) counts[await migrateResultFiles(store, row.id)]++;
    console.log(JSON.stringify(counts));
  }
} finally {
  await owner.close();
}
