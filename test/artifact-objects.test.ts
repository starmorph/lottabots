import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import {
  artifactObjectsFromEnv,
  objectKey,
  type ArtifactObjects,
} from '../src/storage/artifact-objects.ts';
import { migrateArtifactBytes } from '../src/storage/artifact-migration.ts';
import { ArtifactSharing, readSharedArtifact } from '../src/artifact-sharing/sharing.ts';

function memoryObjects() {
  const files = new Map<string, Buffer>();
  const objects: ArtifactObjects = {
    location: 'test:private:objects',
    async put(key, bytes) {
      files.set(key, Buffer.from(bytes));
    },
    async get(key) {
      const bytes = files.get(key);
      if (!bytes) throw new Error('Not found');
      return Buffer.from(bytes);
    },
    async delete(key) {
      files.delete(key);
    },
  };
  return { objects, files };
}
async function database(t: TestContext, artifactObjects?: ArtifactObjects) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('Use npm test');
  const schema = 'test_objects_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  let store = await Store.open(url, { schema, artifactObjects });
  await initializeLegacyStarterFixture(store);
  t.after(async () => {
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return {
    get store() {
      return store;
    },
    async reopen() {
      await store.close();
      store = await Store.open(url, { schema, artifactObjects });
      return store;
    },
  };
}

test('external files survive restart; metadata hides location and shares resolve the published object', async (t) => {
  const { objects, files } = memoryObjects();
  const db = await database(t, objects);
  const artifact = await db.store.saveArtifact({
    name: 'report.md',
    content: '# Original',
    mime: 'text/markdown',
  });
  const [row] = await db.store.query<{ content: Buffer; json: Record<string, unknown> }>(
    'SELECT content,json FROM artifacts WHERE id=$1',
    [artifact.id],
  );
  assert.equal(row.content.length, 0);
  assert.ok(row.json.objectStorage);
  assert.equal(files.size, 1);
  assert.doesNotMatch(JSON.stringify(await db.store.artifacts()), /objectStorage|test:private/);
  assert.doesNotMatch(
    JSON.stringify(await db.store.artifact(artifact.id, true)),
    /objectStorage|test:private/,
  );
  const secret = 's'.repeat(40);
  const sharing = new ArtifactSharing(db.store, secret, 'https://bots.example');
  const state = await sharing.create(artifact.id);
  assert.ok(state.share);
  const token = new URL(state.share.url).pathname.split('/').at(-1)!;
  const draft = await db.store.saveArtifact({
    name: 'report.md',
    content: '# Updated',
    mime: 'text/markdown',
    replacesArtifactId: artifact.id,
  });
  const store = await db.reopen();
  assert.equal((await store.artifact(draft.id, true)).content.toString(), '# Updated');
  assert.equal((await readSharedArtifact(store, secret, token))?.content.toString(), '# Original');
  const resumed = new ArtifactSharing(store, secret, 'https://bots.example');
  assert.equal((await resumed.publish(draft.id, artifact.id)).share?.url, state.share.url);
  assert.equal((await readSharedArtifact(store, secret, token))?.content.toString(), '# Updated');
  await resumed.revoke(artifact.id);
  await assert.rejects(readSharedArtifact(store, secret, token), /Share unavailable/);
});

test('storage failures never expose an artifact or silently store bytes in Postgres', async (t) => {
  const { objects, files } = memoryObjects();
  const { store } = await database(t, objects);
  objects.put = async () => {
    throw new Error('Upload unavailable');
  };
  await assert.rejects(
    store.saveArtifact({ name: 'file.txt', content: 'Private' }),
    /Upload unavailable/,
  );
  assert.equal((await store.artifacts()).length, 0);
  objects.put = async (key) => {
    files.set(key, Buffer.from('Wrong bytes'));
  };
  await assert.rejects(store.saveArtifact({ name: 'file.txt', content: 'Private' }), /integrity/);
  assert.equal((await store.artifacts()).length, 0);
});

test('reads reject corrupted bytes, another tenant key, and changed storage configuration', async (t) => {
  const { objects, files } = memoryObjects();
  const { store } = await database(t, objects);
  const artifact = await store.saveArtifact({ name: 'file.txt', content: 'Private' });
  const key = objectKey(artifact);
  files.set(key, Buffer.from('Altered'));
  await assert.rejects(store.artifact(artifact.id, true), /integrity/);
  files.set(key, Buffer.from('Private'));
  store.workspaceId = 'different-tenant';
  await assert.rejects(store.artifact(artifact.id, true), /configuration/);
  store.workspaceId = undefined;
  store.artifactObjects = undefined;
  await assert.rejects(store.artifact(artifact.id, true), /configuration/);
  assert.equal((await store.artifact(artifact.id)).name, 'file.txt');
});

test('explicit migration preserves IDs and share URLs and clears bytes only after verified upload', async (t) => {
  const { objects, files } = memoryObjects();
  const { store } = await database(t);
  const artifact = await store.saveArtifact({ name: 'old.txt', content: 'Existing file' });
  const share = new ArtifactSharing(store, 's'.repeat(40), 'https://bots.example');
  const before = await share.create(artifact.id);
  store.artifactObjects = objects;
  assert.equal((await store.artifact(artifact.id, true)).content.toString(), 'Existing file');
  const put = objects.put;
  objects.put = async () => {
    throw new Error('Unavailable');
  };
  await assert.rejects(migrateArtifactBytes(store, artifact.id), /Unavailable/);
  assert.equal((await store.artifact(artifact.id, true)).content.toString(), 'Existing file');
  objects.put = put;
  assert.equal(await migrateArtifactBytes(store, artifact.id), 'migrated');
  assert.equal(await migrateArtifactBytes(store, artifact.id), 'already-external');
  assert.equal(files.size, 1);
  assert.equal(
    (await store.query<{ content: Buffer }>('SELECT content FROM artifacts'))[0].content.length,
    0,
  );
  assert.deepEqual(await share.state(artifact.id), before);
  assert.equal((await store.artifact(artifact.id, true)).content.toString(), 'Existing file');
});

test('storage configuration is explicit and rejects partial configuration', () => {
  assert.equal(artifactObjectsFromEnv({}), undefined);
  assert.throws(() => artifactObjectsFromEnv({ ARTIFACT_STORAGE: 's3' }), /Unsupported/);
  assert.throws(() => artifactObjectsFromEnv({ ARTIFACT_STORAGE: 'render' }), /WORKSPACE/);
  assert.throws(
    () =>
      artifactObjectsFromEnv({
        ARTIFACT_STORAGE: 'render',
        ARTIFACT_RENDER_WORKSPACE_ID: 'tea-test',
        ARTIFACT_RENDER_REGION: 'oregon',
        ARTIFACT_STORAGE_NAMESPACE: 'test',
      }),
    /API_KEY/,
  );
});
