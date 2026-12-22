import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';

const generic =
  'The last action stopped before its result could be confirmed. It was not repeated. Check the affected service before repeating that action.';
const modelFailure =
  'The model request failed or its response could not be saved. No further tools were run. Send a new message to try again.';
const specific =
  'The command returned a result, but saving it could not be confirmed (HTTP 503). The sandbox was kept and the command was not run again.';

async function setup(t: TestContext, pendingKey = 'tool:0:0') {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_skill_failure_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const terminated: string[] = [];
  const lab = await Lab.open(
    store,
    {
      modelProvider: 'openai',
      model: 'fixture',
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
    try {
      await lab.close();
    } finally {
      await store.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
  const bot = await store.createBot(
    { name: 'Result failure fixture', enabledTools: ['skills_run'] },
    randomUUID(),
  );
  const task = await lab.submit(bot.id, 'Read a repository');
  await lab.pump(bot.id);
  const pending = await store.task(task.id);
  assert.ok(pending.attemptId);
  const identity = { attemptId: pending.attemptId, executionId: 'worker-fixture' };
  await lab.claimRun(task.id, {
    ...identity,
    modelConfiguration: { provider: 'openai', model: 'fixture', protocolVersion: 1 },
  });
  const call = {
    ...identity,
    callId: 'read-repository',
    name: 'run_command',
    args: { command: 'printf repository' },
  };
  await lab.skillStart(task.id, call);
  await lab.requestWorkspace(task.id, {
    ...identity,
    callId: call.callId,
    reason: 'Requested read',
  });
  const session = lab.desktop(bot.id);
  assert.ok(session);
  session.sandboxId = 'sandbox-fixture';
  session.workspaceReady = true;
  await lab.skillInput(task.id, call);
  await lab.taskRecovery(task.id, {
    ...identity,
    phase: 'begin',
    key: pendingKey,
    input: { id: call.callId, name: call.name, input: call.args },
  });
  const operation = await store.skillOperation(task.id, call.callId);
  assert.ok(operation);
  const finish = (metadata: unknown = { callId: call.callId, httpStatus: 503 }) =>
    lab.finishRun(task.id, {
      ...identity,
      error: true,
      text: 'SECRET untrusted worker detail',
      resultAcknowledgementFailure: metadata,
    });
  return { store, lab, bot, task, identity, call, session, operation, finish, terminated };
}

for (const status of ['running', 'completed', 'failed']) {
  void test(`a fenced ${status} skill keeps its specific result-saving failure while durable recovery stays blocked`, async (t) => {
    const f = await setup(t);
    if (status !== 'running') {
      await f.store.saveSkillOperation({ ...f.operation, status });
      f.session.skillBusy = null;
    }
    const busy = f.session.skillBusy;
    assert.deepEqual(await f.finish(), { ok: true });
    const task = await f.store.task(f.task.id);
    assert.equal(task.status, 'failed');
    assert.equal(task.result, specific);
    assert.equal(task.recovery?.pending, 'tool:0:0');
    assert.equal(task.recovery?.status, 'blocked');
    assert.deepEqual(f.session.skillBusy, busy);
    assert.equal(f.session.stopped, false);
    assert.equal(f.session.mode, 'human');
    assert.equal(f.session.activeTaskId, null);
    assert.equal((await f.store.bot(f.bot.id)).paused, true);
    assert.deepEqual(f.terminated, []);
    await assert.rejects(
      f.lab.resumeTask(task.id, { revision: task.recovery?.revision }),
      /uncertain/,
    );
  });
}

void test('a valid acknowledgement failure without HTTP metadata uses only server-generated text', async (t) => {
  const f = await setup(t);
  await f.finish({ callId: f.call.callId });
  assert.equal((await f.store.task(f.task.id)).result, specific.replace(' (HTTP 503)', ''));
});

for (const metadata of [
  null,
  { callId: 'missing' },
  { callId: 'read-repository', httpStatus: '503' },
  { callId: 'read-repository', httpStatus: 99 },
  { callId: 'read-repository', httpStatus: 600 },
  { callId: 'read-repository', httpStatus: 503.5 },
  { callId: 'read-repository', cause: 'SECRET' },
]) {
  void test(`unproven acknowledgement metadata retains generic pending failure: ${JSON.stringify(metadata)}`, async (t) => {
    const f = await setup(t);
    await f.finish(metadata);
    assert.equal((await f.store.task(f.task.id)).result, generic);
    assert.equal((await f.store.task(f.task.id)).recovery?.pending, 'tool:0:0');
    assert.deepEqual(f.terminated, []);
  });
}

for (const change of [
  'attempt',
  'execution',
  'session',
  'uncertain',
  'interrupted',
  'busy',
] as const) {
  void test(`mismatched skill ${change} cannot claim confirmed execution in a pending failure`, async (t) => {
    const f = await setup(t);
    if (change === 'busy') f.session.skillBusy = { taskId: f.task.id, callId: 'another-call' };
    else
      await f.store.saveSkillOperation({
        ...f.operation,
        ...(change === 'attempt' ? { attemptId: 'another-attempt' } : {}),
        ...(change === 'execution' ? { executionId: 'another-worker' } : {}),
        ...(change === 'session' ? { sessionId: randomUUID() } : {}),
        ...(['uncertain', 'interrupted'].includes(change) ? { status: change } : {}),
      });
    await f.finish();
    assert.equal((await f.store.task(f.task.id)).result, generic);
    assert.equal((await f.store.task(f.task.id)).recovery?.pending, 'tool:0:0');
    assert.deepEqual(f.terminated, []);
  });
}

void test('skill metadata cannot replace a pending model failure', async (t) => {
  const f = await setup(t, 'model:0');
  await f.finish();
  assert.equal((await f.store.task(f.task.id)).result, modelFailure);
  assert.equal((await f.store.task(f.task.id)).recovery?.pending, 'model:0');
});

void test('skill metadata cannot replace a pending attachment failure', async (t) => {
  const f = await setup(t, 'attachment:0');
  await f.finish();
  assert.equal((await f.store.task(f.task.id)).result, generic);
  assert.equal((await f.store.task(f.task.id)).recovery?.pending, 'attachment:0');
});

void test('an older completed skill cannot describe a different busy operation', async (t) => {
  const f = await setup(t);
  await f.store.saveSkillOperation({ ...f.operation, status: 'completed' });
  f.session.skillBusy = { taskId: f.task.id, callId: 'newer-command' };
  await f.finish();
  assert.equal((await f.store.task(f.task.id)).result, generic);
  assert.deepEqual(f.session.skillBusy, { taskId: f.task.id, callId: 'newer-command' });
});

void test('late acknowledgement failure cannot finish a replacement execution', async (t) => {
  const f = await setup(t);
  const task = await f.store.task(f.task.id);
  await f.store.saveTask({ ...task, executionId: 'replacement-worker' });
  assert.deepEqual(await f.finish(), { ignored: true });
  assert.equal((await f.store.task(f.task.id)).status, 'running');
  assert.equal(f.session.activeTaskId, f.task.id);
  assert.equal(f.session.mode, 'agent');
  assert.deepEqual(f.terminated, []);
});
