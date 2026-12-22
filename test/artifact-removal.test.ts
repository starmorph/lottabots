import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { testStore } from './helpers/model-database.ts';
import { createApp } from '../src/server.ts';
import { ArtifactSharing, readSharedArtifact } from '../src/artifact-sharing/sharing.ts';
import type { ArtifactObjects } from '../src/storage/artifact-objects.ts';

const secret = 's'.repeat(40);
const origin = 'https://example.test';

async function fixture(t: TestContext) {
  const store = await testStore(t);
  const app = await createApp(
    {
      agentConfigured: true,
      executionEnabled: false,
      seconds: 900,
      port: 0,
      bridgeSecret: secret,
      publicUrl: origin,
      appUrl: origin,
      managedReadiness: true,
    },
    {
      dispatch: async () => {
        throw new Error('No dispatch in removal tests');
      },
      terminate: async () => {},
      authenticate: async (request) =>
        request.headers.authorization === 'Bearer operator'
          ? { id: 'operator', expiresAt: Date.now() + 60000 }
          : null,
    },
    store,
  );
  t.after(async () => {
    await app.close();
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  app.activate();
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const remove = (id: string, { method = 'POST', auth = true } = {}) =>
    fetch(`${url}/api/artifacts/${id}/remove`, {
      method,
      headers: {
        ...(auth ? { Authorization: 'Bearer operator' } : {}),
        ...(method === 'GET' ? {} : { Origin: origin, 'Content-Type': 'application/json' }),
      },
      body: method === 'GET' ? undefined : '{}',
    });
  const bot = await store.createBot({ name: 'Library bot', enabledTools: [] }, randomUUID());
  return { store, remove, bot };
}

async function withPreview(
  store: Awaited<ReturnType<typeof fixture>>['store'],
  input: { name: string; replacesArtifactId?: string },
) {
  const document = await store.saveArtifact({ ...input, content: `${input.name} body` });
  const preview = await store.saveArtifact({
    name: `${input.name}.preview.md`,
    mime: 'text/markdown',
    content: `Preview of ${input.name}`,
  });
  await store.query(
    "UPDATE artifacts SET json=jsonb_set(json,'{previewArtifactId}',to_jsonb($2::text)) WHERE id=$1",
    [document.id, preview.id],
  );
  return { document, preview };
}

test('removing a library file removes every version, its previews and its public link', async (t) => {
  const { store, remove } = await fixture(t);
  const first = await withPreview(store, { name: 'report.txt' });
  const second = await withPreview(store, {
    name: 'report.txt',
    replacesArtifactId: first.document.id,
  });
  const unrelated = await store.saveArtifact({ name: 'keep.txt', content: 'Keep me' });
  const sharing = new ArtifactSharing(store, secret, origin);
  const share = await sharing.create(second.document.id);
  assert.ok(share.share);
  const token = new URL(share.share.url).pathname.split('/').at(-1) ?? '';
  await readSharedArtifact(store, secret, token);

  assert.equal((await remove(second.document.id, { auth: false })).status, 401);
  assert.equal((await remove(second.document.id, { method: 'GET' })).status, 405);
  const response = await remove(second.document.id);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { removedIds: string[] };
  assert.deepEqual(
    new Set(body.removedIds),
    new Set([first.document.id, first.preview.id, second.document.id, second.preview.id]),
  );
  assert.deepEqual(
    (await store.artifacts()).map((artifact) => artifact.id),
    [unrelated.id],
  );
  await assert.rejects(store.artifact(first.document.id), /Artifact not found/);
  await assert.rejects(readSharedArtifact(store, secret, token));
  assert.equal((await remove(second.document.id)).status, 400, 'a second removal is not found');
});

test('removing a preview alone detaches it and keeps its document', async (t) => {
  const { store, remove } = await fixture(t);
  const { document, preview } = await withPreview(store, { name: 'notes.txt' });
  const response = await remove(preview.id);
  assert.equal(response.status, 200);
  assert.deepEqual(((await response.json()) as { removedIds: string[] }).removedIds, [preview.id]);
  const kept = await store.artifact(document.id);
  assert.equal(kept.previewArtifactId, undefined);
});

test('files used by unfinished work or active routines stay in the library', async (t) => {
  const { store, remove, bot } = await fixture(t);
  const attached = await store.saveArtifact({ name: 'brief.txt', content: 'Task input' });
  const task = await store.createTask(bot.id, 'Read the brief', { artifactIds: [attached.id] });
  const blocked = await remove(attached.id);
  assert.equal(blocked.status, 400);
  assert.match(((await blocked.json()) as { error: string }).error, /unfinished work/);
  assert.ok(await store.artifact(attached.id));
  await store.saveTask({ ...task, status: 'completed' });
  assert.equal((await remove(attached.id)).status, 200);

  const scheduled = await store.saveArtifact({ name: 'weekly.txt', content: 'Routine input' });
  const routineId = randomUUID();
  await store.query('INSERT INTO routines(id,bot_id,json) VALUES ($1,$2,$3)', [
    routineId,
    bot.id,
    { id: routineId, botId: bot.id, name: 'Weekly digest', artifactIds: [scheduled.id] },
  ]);
  const routineBlocked = await remove(scheduled.id);
  assert.equal(routineBlocked.status, 400);
  assert.match(((await routineBlocked.json()) as { error: string }).error, /Weekly digest routine/);
  await store.query(
    "UPDATE routines SET json=json || jsonb_build_object('deletedAt',1) WHERE id=$1",
    [routineId],
  );
  assert.equal((await remove(scheduled.id)).status, 200);
});

test('external objects are deleted only after the removal commits', async (t) => {
  const { store, remove } = await fixture(t);
  const files = new Map<string, Buffer>();
  const objects: ArtifactObjects = {
    location: 'test:private:removal',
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
  store.artifactObjects = objects;
  const artifact = await store.saveArtifact({ name: 'external.txt', content: 'Object bytes' });
  assert.equal(files.size, 1);
  const removed = await store.removeArtifact(artifact.id);
  assert.deepEqual(removed.removedIds, [artifact.id]);
  assert.deepEqual(removed.objectKeys, [...files.keys()]);
  assert.equal(files.size, 1, 'storage removal leaves object cleanup to the committed caller');

  const routed = await store.saveArtifact({ name: 'routed.txt', content: 'Route bytes' });
  assert.equal(files.size, 2);
  assert.equal((await remove(routed.id)).status, 200);
  assert.deepEqual(
    [...files.keys()],
    removed.objectKeys,
    'the route deletes only the removed object, after commit',
  );
});
