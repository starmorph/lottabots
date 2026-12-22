import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { FileService } from '../src/files/service.ts';
import { Lab } from '../src/lab.ts';
import type { ArtifactObjects } from '../src/storage/artifact-objects.ts';
import { migrateWorkingFileBytes } from '../src/storage/working-file-migration.ts';
import { testStore, testTenancy } from './helpers/model-database.ts';

async function fixture(t: TestContext) {
  const store = await testStore(t);
  const data = new Map<string, Buffer>();
  let puts = 0,
    gets = 0;
  const objects: ArtifactObjects = {
    location: 'test:private:working-files',
    async put(key, bytes) {
      puts++;
      data.set(key, Buffer.from(bytes));
    },
    async get(key) {
      gets++;
      const bytes = data.get(key);
      if (!bytes) throw new Error('Unavailable');
      return Buffer.from(bytes);
    },
    async delete(key) {
      data.delete(key);
    },
  };
  store.artifactObjects = objects;
  return { store, files: new FileService(store), objects, data, counts: () => ({ puts, gets }) };
}
const snapshot = (...files: [string, string][]) =>
  files.map(([path, content]) => ({ path, base64: Buffer.from(content).toString('base64') }));

test('working files restore after restart, hide references and upload only changed contents', async (t) => {
  const f = await fixture(t);
  const input = snapshot(['draft.md', 'first\nneedle'], ['empty.txt', '']);
  const first = await f.files.replace('scout', input);
  assert.equal(f.counts().puts, 2);
  assert.ok(first.files.every((file) => file.sha256?.length === 64));
  const beforeList = f.counts();
  assert.doesNotMatch(JSON.stringify(await f.files.list('scout')), /objectStorage|working-files/);
  assert.deepEqual(f.counts(), beforeList);
  assert.deepEqual(await f.files.replace('scout', input), first);
  assert.equal(f.counts().puts, 2);
  assert.equal(
    (
      await f.store.query<{ total: number }>(
        'SELECT sum(octet_length(content))::int AS total FROM bot_files',
      )
    )[0].total,
    0,
  );
  const [{ schema }] = await f.store.query<{ schema: string }>('SELECT current_schema() AS schema');
  await f.store.close();
  const resumed = await Store.open(process.env.TEST_DATABASE_URL!, {
    schema,
    artifactObjects: f.objects,
  });
  t.after(() => resumed.close());
  const files = new FileService(resumed);
  assert.deepEqual(await files.snapshot('scout'), input);
  const task = await resumed.createTask('scout', 'Files');
  const found = await files.tool(task, 'search_files', { query: 'needle' });
  assert.match(JSON.stringify(found), /needle/);
  const published = await files.tool(task, 'publish_file', { path: 'draft.md' });
  assert.ok('id' in published && typeof published.id === 'string');
  await files.write('scout', 'draft.md', Buffer.from('updated'), first.files[0].version);
  assert.equal((await resumed.artifact(published.id, true)).content.toString(), 'first\nneedle');
  await assert.rejects(
    files.write('scout', 'draft.md', Buffer.from('stale'), first.files[0].version),
    /changed/,
  );
  assert.equal((await files.get('scout', 'empty.txt')).json.version, first.files[1].version);
});

test('failed uploads, corrupt readback and outer rollback retain the complete previous checkpoint', async (t) => {
  const f = await fixture(t);
  const input = snapshot(['keep.txt', 'committed'], ['remove.txt', 'still here']);
  await f.files.replace('scout', input);
  const put = f.objects.put;
  let attempts = 0;
  f.objects.put = async (...args) => {
    if (++attempts === 2) throw new Error('Upload failed');
    await put(...args);
  };
  await assert.rejects(
    f.files.replace('scout', snapshot(['keep.txt', 'new'], ['added.txt', 'new'])),
    /Upload failed/,
  );
  assert.deepEqual(await f.files.snapshot('scout'), input);
  f.objects.put = async (key) => {
    f.data.set(key, Buffer.from('corrupt'));
  };
  await assert.rejects(f.files.replace('scout', snapshot(['keep.txt', 'new'])), /integrity/);
  assert.deepEqual(await f.files.snapshot('scout'), input);
  f.objects.put = put;
  await assert.rejects(
    f.store.transaction(async () => {
      await f.files.replace('scout', snapshot(['keep.txt', 'new']));
      throw new Error('Authorization revoked');
    }),
    /revoked/,
  );
  assert.deepEqual(await f.files.snapshot('scout'), input);
  assert.ok(f.data.size > 2, 'Unreferenced objects are retained after rollback');
});

test('reads fail closed on corruption, wrong bot, tenant or provider configuration', async (t) => {
  const f = await fixture(t);
  await f.files.write('scout', 'private.txt', Buffer.from('private'), null);
  const [key] = f.data.keys();
  f.data.set(key, Buffer.from('changed'));
  await assert.rejects(f.files.get('scout', 'private.txt'), /integrity/);
  f.data.set(key, Buffer.from('private'));
  await f.store.query(
    "INSERT INTO bot_files(bot_id,path,json,content) SELECT 'maker',path,json,content FROM bot_files WHERE bot_id='scout'",
  );
  await assert.rejects(f.files.get('maker', 'private.txt'), /configuration/);
  f.store.workspaceId = 'other-tenant';
  await assert.rejects(f.files.snapshot('scout'), /configuration/);
  f.store.workspaceId = undefined;
  f.store.artifactObjects = undefined;
  await assert.rejects(f.files.get('scout', 'private.txt'), /configuration/);
  await assert.rejects(
    f.files.replace('scout', snapshot(['private.txt', 'replacement'])),
    /configuration/,
  );
  assert.equal((await f.files.list('scout')).files.length, 1);
});

test('explicit migration preserves old versions and verifies bytes before clearing Postgres', async (t) => {
  const f = await fixture(t);
  f.store.artifactObjects = undefined;
  const original = await f.files.write('scout', 'old.txt', Buffer.from('legacy'), null);
  // Real legacy rows predate checksums.
  await f.store.query("UPDATE bot_files SET json=json-'sha256'");
  f.store.artifactObjects = f.objects;
  assert.equal((await f.files.get('scout', 'old.txt')).content.toString(), 'legacy');
  const put = f.objects.put;
  f.objects.put = async () => {
    throw new Error('Unavailable');
  };
  await assert.rejects(migrateWorkingFileBytes(f.store, 'scout', 'old.txt'), /Unavailable/);
  assert.equal((await f.files.get('scout', 'old.txt')).content.toString(), 'legacy');
  f.objects.put = put;
  assert.equal(await migrateWorkingFileBytes(f.store, 'scout', 'old.txt'), 'migrated');
  assert.equal(await migrateWorkingFileBytes(f.store, 'scout', 'old.txt'), 'already-external');
  assert.equal((await f.files.get('scout', 'old.txt')).json.version, original.version);
  assert.equal(f.counts().puts, 1);
  assert.equal(
    (await f.store.query<{ content: Buffer }>('SELECT content FROM bot_files'))[0].content.length,
    0,
  );
});

test('tenant file references cannot be read by another workspace', async (t) => {
  const db = await testTenancy(t);
  const f = await fixture(t);
  db.A.artifactObjects = f.objects;
  db.B.artifactObjects = f.objects;
  const [a] = await db.A.bots(),
    [b] = await db.B.bots();
  const A = new FileService(db.A),
    B = new FileService(db.B);
  await A.write(a.id, 'private.txt', Buffer.from('private'), null);
  await assert.rejects(B.get(a.id, 'private.txt'), /not found/);
  const [row] = await db.A.query<{ json: unknown; content: Buffer }>(
    'SELECT json,content FROM bot_files',
  );
  await db.B.query('INSERT INTO bot_files(bot_id,path,json,content) VALUES ($1,$2,$3,$4)', [
    b.id,
    'private.txt',
    row.json,
    row.content,
  ]);
  await assert.rejects(B.get(b.id, 'private.txt'), /configuration/);
});

test('result receipt replay does not upload again; revoked membership rolls back checkpoint and receipt', async (t) => {
  const f = await fixture(t);
  let member = true;
  const bot = await f.store.createBot(
    { name: 'Files', enabledTools: ['files', 'skills_run'] },
    'external-files',
  );
  const lab = await Lab.open(
    f.store,
    {
      agentConfigured: true,
      seconds: 600,
      publicUrl: 'https://example.test',
      port: 0,
      bridgeSecret: 'test-secret',
    },
    {
      dispatch: async () => 'run',
      terminate: async () => {},
      assertMembership: async () => {
        if (!member) throw new Error('Membership revoked');
      },
    },
  );
  t.after(async () => {
    member = true;
    await lab.close();
  });
  const submitted = await lab.submit(bot.id, 'Work');
  await lab.pump(bot.id);
  const task = await f.store.task(submitted.id);
  const identity = { attemptId: task.attemptId!, executionId: 'worker' };
  await lab.claimRun(task.id, identity);
  const skill = (await f.store.skills(bot.id))[0].name;
  await lab.skillStart(task.id, {
    ...identity,
    name: 'run_skill',
    args: { skill, command: 'echo hello' },
    callId: 'run',
  });
  await lab.requestWorkspace(task.id, { ...identity, callId: 'run', reason: 'Work' });
  const session = lab.desktop(bot.id)!;
  session.workspaceReady = true;
  session.sandboxId = 'fixture';
  await lab.skillInput(task.id, { ...identity, callId: 'run' });
  const result = {
    ...identity,
    callId: 'run',
    outputs: [],
    stdout: 'done',
    files: snapshot(['saved.txt', 'saved']),
  };
  const put = f.objects.put;
  f.objects.put = async (...args) => {
    await put(...args);
    member = false;
  };
  await assert.rejects(lab.skillFinish(task.id, result), /revoked/);
  member = true;
  assert.deepEqual((await f.files.list(bot.id)).files, []);
  assert.equal((await f.store.skillOperation(task.id, 'run')).status, 'running');
  f.objects.put = put;
  const confirmed = await lab.skillFinish(task.id, result);
  const beforeReplay = f.counts();
  assert.deepEqual(await lab.skillFinish(task.id, result), confirmed);
  assert.deepEqual(f.counts(), beforeReplay);
  assert.deepEqual(await f.files.snapshot(bot.id), result.files);
  await assert.rejects(lab.skillFinish(task.id, { ...result, executionId: 'stale' }), /stale|owns/);
});
