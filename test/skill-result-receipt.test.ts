import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';

async function setup(t: TestContext, name: 'run_command' | 'install_skill' = 'run_command') {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_skill_ack_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const terminated: string[] = [];
  const lab = await Lab.open(
    store,
    {
      agentConfigured: true,
      seconds: 900,
      port: 0,
      bridgeSecret: 'b'.repeat(40),
      publicUrl: 'https://example.test',
    },
    {
      dispatch: async () => 'workflow',
      terminate: async (id) => {
        terminated.push(id);
      },
    },
  );
  t.after(async () => {
    await lab.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const bot = await store.createBot(
    { name: 'Receipt fixture', enabledTools: ['skills_run', 'skills_install', 'files'] },
    randomUUID(),
  );
  const task = await lab.submit(bot.id, 'Run a confirmed command');
  await lab.pump(bot.id);
  const pending = await store.task(task.id);
  assert.ok(pending.attemptId);
  const identity = { attemptId: pending.attemptId, executionId: 'worker-fixture' };
  await lab.claimRun(task.id, identity);
  const call = {
    ...identity,
    callId: 'operation',
    name,
    args: name === 'install_skill' ? { source: 'owner/repo' } : { command: 'printf confirmed' },
  };
  const started = await lab.skillStart(task.id, call);
  await lab.requestWorkspace(task.id, {
    ...identity,
    callId: call.callId,
    reason: 'Requested operation',
  });
  const session = lab.desktop(bot.id);
  assert.ok(session);
  session.sandboxId = 'sandbox-fixture';
  session.workspaceReady = true;
  await lab.skillInput(task.id, call);
  const payload = {
    ...identity,
    callId: call.callId,
    stdout: 'confirmed',
    stderr: '',
    exitCode: 0,
    files: [{ path: 'result.txt', base64: Buffer.from('durable file').toString('base64') }],
    outputs: [
      {
        name: 'result.txt',
        mime: 'text/plain',
        base64: Buffer.from('artifact').toString('base64'),
      },
    ],
  };
  return { store, lab, bot, task, identity, call, session, started, payload, terminated };
}

void test('skill reservation advertises exact result acknowledgement support', async (t) => {
  const { started } = await setup(t);
  assert.deepEqual(started, { completed: false, acknowledgementVersion: 1 });
});

void test('lost result response and concurrent duplicate acknowledgements commit effects once', async (t) => {
  const { store, lab, bot, task, session, payload, terminated } = await setup(t);
  const first = await lab.skillFinish(task.id, payload);
  const [retry, concurrent] = await Promise.all([
    lab.skillFinish(task.id, payload),
    lab.skillFinish(task.id, payload),
  ]);
  assert.deepEqual(retry, first);
  assert.deepEqual(concurrent, first);
  assert.equal((await store.artifacts()).length, 1);
  assert.equal(
    (await store.chats(bot.id)).filter((message) => message.kind === 'artifact').length,
    1,
  );
  assert.equal((await lab.files.snapshot(bot.id)).length, 1);
  assert.equal(session.skillBusy, null);
  assert.deepEqual(terminated, []);
});

void test('concurrent first acknowledgements serialize before creating artifacts or chat', async (t) => {
  const { store, lab, bot, task, payload } = await setup(t);
  const [first, second] = await Promise.all([
    lab.skillFinish(task.id, payload),
    lab.skillFinish(task.id, payload),
  ]);
  assert.deepEqual(second, first);
  assert.equal((await store.artifacts()).length, 1);
  assert.equal(
    (await store.chats(bot.id)).filter((message) => message.kind === 'artifact').length,
    1,
  );
});

void test('a committed receipt releases a retained fence after acknowledgement completion is lost', async (t) => {
  const { store, lab, task, session, payload } = await setup(t);
  const atomic = lab.atomic.bind(lab);
  let loseCompletion = true;
  lab.atomic = async <T>(operation: () => Promise<T>): Promise<T> => {
    const result = await atomic(operation);
    if (
      loseCompletion &&
      (await store.skillOperation(task.id, payload.callId)).status === 'completed'
    ) {
      loseCompletion = false;
      throw new Error('Lost acknowledgement completion');
    }
    return result;
  };
  await assert.rejects(lab.skillFinish(task.id, payload), /Lost acknowledgement completion/);
  assert.deepEqual(session.skillBusy, { taskId: task.id, callId: payload.callId });
  const receipt = await store.skillOperation(task.id, payload.callId);
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(await lab.skillFinish(task.id, payload), receipt.result);
  assert.equal(session.skillBusy, null);
  assert.equal((await store.artifacts()).length, 1);
});

void test('installed skill receipts replay without reinstalling or rewriting durable files', async (t) => {
  const { store, lab, bot, task, payload } = await setup(t, 'install_skill');
  const install = store.installSkills.bind(store),
    replace = lab.files.replace.bind(lab.files);
  let installations = 0,
    fileReplacements = 0;
  store.installSkills = (...args: Parameters<Store['installSkills']>) => {
    installations++;
    return install(...args);
  };
  lab.files.replace = (...args: Parameters<typeof replace>) => {
    fileReplacements++;
    return replace(...args);
  };
  const finished = {
    ...payload,
    skills: [
      {
        name: 'receipt-fixture',
        files: {
          'SKILL.md': Buffer.from(
            '---\nname: receipt-fixture\ndescription: Test installed receipt\n---\nUse this fixture.',
          ).toString('base64'),
        },
      },
    ],
  };
  const first = await lab.skillFinish(task.id, finished);
  const persisted = await store.query<{ json: unknown }>(
    'SELECT json FROM bot_skills WHERE bot_id=$1 AND name=$2',
    [bot.id, 'receipt-fixture'],
  );
  assert.deepEqual(await lab.skillFinish(task.id, finished), first);
  assert.equal(installations, 1);
  assert.equal(fileReplacements, 1);
  assert.deepEqual(
    await store.query<{ json: unknown }>(
      'SELECT json FROM bot_skills WHERE bot_id=$1 AND name=$2',
      [bot.id, 'receipt-fixture'],
    ),
    persisted,
  );
});

void test('trusted receipt replay remains membership-bound after task completion', async (t) => {
  const { store, lab, task, payload } = await setup(t);
  const result = await lab.skillFinish(task.id, payload);
  await store.finishTask(task.id, 'completed', 'Done');
  assert.deepEqual(await lab.skillFinish(task.id, payload), result);
  lab.deps.assertMembership = async () => {
    throw new Error('Bot Hub access revoked');
  };
  await assert.rejects(lab.skillFinish(task.id, payload), /Bot Hub access revoked/);
});

void test('failed result receipts replay exactly and reject altered payloads or worker identities', async (t) => {
  const { store, lab, task, payload, session } = await setup(t);
  const failure = { ...payload, error: 'Command exited', exitCode: 2 };
  const result = await lab.skillFinish(task.id, failure);
  assert.deepEqual(await lab.skillFinish(task.id, failure), result);
  assert.equal(session.skillBusy, null);
  for (const patch of [
    { stdout: 'different' },
    { exitCode: 3 },
    { attemptId: 'old-attempt' },
    { executionId: 'old-execution' },
  ])
    await assert.rejects(lab.skillFinish(task.id, { ...failure, ...patch }));
  await store.saveTask({
    ...(await store.task(task.id)),
    attemptId: 'replacement-attempt',
    executionId: 'replacement-execution',
  });
  await assert.rejects(lab.skillFinish(task.id, failure));
});

void test('a result transaction rollback preserves the busy fence and all durable effects roll back', async (t) => {
  const { store, lab, bot, task, session, payload } = await setup(t);
  await lab.files.replace(bot.id, [
    { path: 'before.txt', base64: Buffer.from('before').toString('base64') },
  ]);
  const save = store.saveSkillOperation.bind(store);
  store.saveSkillOperation = async (operation) => {
    const saved = await save(operation);
    if (operation.status === 'completed') throw new Error('Injected receipt write failure');
    return saved;
  };
  await assert.rejects(lab.skillFinish(task.id, payload), /Injected receipt write failure/);
  assert.deepEqual(session.skillBusy, { taskId: task.id, callId: payload.callId });
  assert.equal((await store.skillOperation(task.id, payload.callId)).status, 'running');
  assert.deepEqual(
    (await lab.files.snapshot(bot.id)).map((file) => file.path),
    ['before.txt'],
  );
  assert.equal((await store.artifacts()).length, 0);
  assert.equal(
    (await store.chats(bot.id)).filter((message) => message.kind === 'artifact').length,
    0,
  );
  store.saveSkillOperation = save;
  await lab.skillFinish(task.id, payload);
  assert.equal(session.skillBusy, null);
  assert.equal((await store.artifacts()).length, 1);
});

void test('invalid result validation rolls back files and leaves the operation retry fence intact', async (t) => {
  const { store, lab, task, session, payload } = await setup(t);
  await assert.rejects(
    lab.skillFinish(task.id, { ...payload, outputs: [{ name: 'bad.txt' }] }),
    /Invalid output file/,
  );
  assert.deepEqual(session.skillBusy, { taskId: task.id, callId: payload.callId });
  assert.equal((await store.skillOperation(task.id, payload.callId)).status, 'running');
  await lab.skillFinish(task.id, payload);
  assert.equal(session.skillBusy, null);
});
