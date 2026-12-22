import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Lab } from '../src/lab.ts';
import { Store } from '../src/store.ts';
import type { RuntimeDeps } from '../src/runtime-types.ts';
import { encodeResult } from '../shared/contracts/result-outbox.ts';
import { RECOVERY_PREFIX } from '../src/recovery/service.ts';
import { record } from '../shared/contracts/validation.ts';

type Status = Awaited<ReturnType<NonNullable<RuntimeDeps['workflowStatus']>>>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_watchdog_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  let authorized = true,
    dispatches = 0,
    polls = 0;
  const workflowId = 'trn-' + randomUUID().replaceAll('-', '');
  let read: NonNullable<RuntimeDeps['workflowStatus']> = async (id) => ({ id, status: 'running' });
  const lab = await Lab.open(
    store,
    {
      modelProvider: 'openai',
      model: 'fixture',
      agentConfigured: true,
      seconds: 900,
      port: 0,
      publicUrl: 'https://example.test',
      bridgeSecret: 'fixture',
      durableResultStorage: true,
    },
    {
      dispatch: async () => {
        dispatches++;
        return workflowId;
      },
      terminate: async () => {},
      workflowStatus: async (id) => {
        polls++;
        return read(id);
      },
      assertMembership: async () => {
        if (!authorized) throw new Error('Membership revoked');
      },
    },
  );
  t.after(async () => {
    authorized = true;
    lab.closing = false;
    try {
      await lab.close();
    } finally {
      await store.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
  const bot = await store.createBot(
    { name: 'Watchdog fixture', enabledTools: ['skills_run'] },
    randomUUID(),
  );
  const created = await lab.submit(bot.id, 'Inspect repository');
  await lab.pump(bot.id);
  const task = await store.task(created.id);
  assert.ok(task.attemptId);
  const identity = { attemptId: task.attemptId, executionId: 'original-worker' };
  await lab.claimRun(task.id, {
    ...identity,
    modelConfiguration: { provider: 'openai', model: 'fixture', protocolVersion: 1 },
  });
  const prepareCommand = async (saveResult: boolean) => {
    const call = {
      type: 'tool_use',
      id: 'confirmed-command',
      name: 'run_command',
      input: { command: 'inspect repository' },
    };
    const deliveryId = randomUUID();
    const deliver = (value: Record<string, unknown>) =>
      lab.taskRecovery(task.id, { ...identity, ...value }, { deliveryVersion: 2 });
    await deliver({ phase: 'begin', key: 'model:0', input: 'prompt', deliveryId });
    await deliver({
      phase: 'complete',
      key: 'model:0',
      result: { content: [call], stop_reason: 'tool_use' },
      deliveryId,
    });
    await deliver({ phase: 'begin', key: 'tool:0:0', input: call, deliveryId: randomUUID() });
    await lab.skillStart(task.id, {
      ...identity,
      callId: call.id,
      name: call.name,
      args: call.input,
    });
    await lab.requestWorkspace(task.id, {
      ...identity,
      callId: call.id,
      reason: 'Requested command',
    });
    const session = lab.desktop(bot.id);
    assert.ok(session);
    session.workspaceReady = true;
    session.sandboxId = 'sandbox-fixture';
    const input = await lab.skillInput(task.id, {
      ...identity,
      callId: call.id,
      resultStorageVersion: 1,
    });
    assert.ok(input.resultReservation);
    const resultId = input.resultReservation.id;
    if (saveResult) {
      const encoded = encodeResult({
        stdout: 'Saved output survived acknowledgement failure',
        stderr: '',
        exitCode: 0,
      });
      const digest = createHash('sha256').update(encoded).digest('hex');
      await store.query(
        "UPDATE result_outbox SET payload=$2,digest=$3,ready_at=clock_timestamp()-interval '61 seconds' WHERE id=$1",
        [resultId, encoded, digest],
      );
    }
    return { session, resultId };
  };
  return {
    store,
    lab,
    task,
    bot,
    identity,
    workflowId,
    prepareCommand,
    status: (value: NonNullable<RuntimeDeps['workflowStatus']>) => {
      read = value;
    },
    revoke: () => {
      authorized = false;
    },
    get dispatches() {
      return dispatches;
    },
    get polls() {
      return polls;
    },
  };
}

void test('a confirmed failed Workflow ends a task after outbox recovery cleared its pending tool, without rerunning work', async (t) => {
  const f = await fixture(t);
  const { session, resultId } = await f.prepareCommand(true);
  await f.lab.reconcileSkillResults();
  assert.equal((await f.store.task(f.task.id)).status, 'running');
  assert.equal((await f.store.task(f.task.id)).recovery?.pending, null);
  assert.equal((await f.store.skillOperation(f.task.id, 'confirmed-command')).status, 'completed');
  const queued = await f.lab.submit(f.bot.id, 'Queued follow-up must not run automatically');
  f.status(async (id) => ({ id, status: 'failed' }));
  await f.lab.tick();
  await f.lab.tick();
  const stopped = await f.store.task(f.task.id);
  assert.equal(stopped.status, 'interrupted');
  assert.match(stopped.result ?? '', /worker stopped.*Saved results were kept/);
  assert.equal(stopped.recovery?.pending, null);
  assert.equal((await f.store.bot(f.bot.id)).paused, true);
  assert.equal((await f.store.task(queued.id)).status, 'queued');
  assert.equal(f.dispatches, 2); // run-bot and initial start-workspace only
  assert.equal(f.polls, 1);
  assert.equal(session.activeTaskId, null);
  assert.equal(session.agentBusy, false);
  assert.equal(session.stopped, false);
  assert.equal(
    (await f.lab.savedSkillResult(f.task.id, resultId)).result.stdout,
    'Saved output survived acknowledgement failure',
  );
  assert.equal(
    record(await f.store.receipt(f.task.id, RECOVERY_PREFIX + 'tool:0:0')).status,
    'completed',
  );
  assert.deepEqual(await f.lab.finishRun(f.task.id, { ...f.identity, text: 'late success' }), {
    ignored: true,
  });
});

void test('confirmed worker failure retains unknown operation and sandbox fences', async (t) => {
  const f = await fixture(t);
  const { session } = await f.prepareCommand(false);
  const busy = session.skillBusy;
  f.status(async (id) => ({ id, status: 'failed' }));
  await f.lab.tick();
  const task = await f.store.task(f.task.id);
  assert.equal(task.status, 'interrupted');
  assert.equal(task.recovery?.pending, 'tool:0:0');
  assert.equal(task.recovery?.status, 'blocked');
  assert.deepEqual(session.skillBusy, busy);
  assert.equal(session.stopped, false);
  assert.match(task.result ?? '', /operation is still unconfirmed/);
  await assert.rejects(f.lab.taskContext(f.task.id, f.identity), /no longer owns/);
});

void test('deadline watchdog stops chat-only orphaned tasks and does not query or retry the provider', async (t) => {
  const f = await fixture(t);
  const task = await f.store.task(f.task.id);
  await f.store.saveTask({ ...task, executionDeadlineAt: Date.now() - 1 });
  await f.lab.tick();
  assert.equal((await f.store.task(f.task.id)).status, 'interrupted');
  assert.match((await f.store.task(f.task.id)).result ?? '', /execution time limit/);
  assert.equal((await f.store.bot(f.bot.id)).paused, true);
  assert.equal(f.polls, 0);
  assert.equal(f.dispatches, 1);
});

void test('running, paused, unavailable and mismatched provider responses do not imply worker death', async (t) => {
  for (const mode of ['running', 'paused', 'error', 'foreign'] as const)
    await t.test(mode, async (subtest) => {
      const f = await fixture(subtest);
      f.status(async (id) => {
        if (mode === 'error') throw new Error('provider unavailable secret details');
        return {
          id: mode === 'foreign' ? 'foreign-run' : id,
          status: mode === 'foreign' ? 'failed' : mode,
        };
      });
      await f.lab.tick();
      await f.lab.tick();
      assert.equal((await f.store.task(f.task.id)).status, 'running');
      assert.equal((await f.store.bot(f.bot.id)).paused, false);
      assert.equal(f.polls, 1);
      assert.equal(f.dispatches, 1);
    });
});

void test('provider success without a final application callback is interrupted, never synthesized as success', async (t) => {
  const f = await fixture(t);
  f.status(async (id) => ({ id, status: 'succeeded' }));
  await f.lab.tick();
  assert.equal((await f.store.task(f.task.id)).status, 'interrupted');
  assert.equal((await f.store.bot(f.bot.id)).paused, true);
});

void test('late provider status cannot interrupt a replacement worker or cross shutdown and membership fences', async (t) => {
  for (const mode of ['worker', 'workflow', 'shutdown', 'revoked', 'scope'] as const)
    await t.test(mode, async (subtest) => {
      const f = await fixture(subtest);
      const started = deferred<void>(),
        response = deferred<Status>();
      f.status(async () => {
        started.resolve();
        return response.promise;
      });
      const checking = f.lab.tick();
      await started.promise;
      const task = await f.store.task(f.task.id);
      if (mode === 'worker') await f.store.saveTask({ ...task, executionId: 'replacement-worker' });
      if (mode === 'workflow')
        await f.store.saveTask({ ...task, workflowId: 'replacement-workflow' });
      if (mode === 'scope')
        await f.store.saveTask({
          ...task,
          authorization: { userId: 'foreign', workspaceId: 'foreign', authorizationVersion: 2 },
        });
      if (mode === 'shutdown') f.lab.closing = true;
      if (mode === 'revoked') f.revoke();
      response.resolve({ id: f.workflowId, status: 'failed' });
      if (mode === 'revoked') await assert.rejects(checking, /Membership revoked/);
      else await checking;
      assert.equal((await f.store.task(f.task.id)).status, 'running');
      assert.equal((await f.store.bot(f.bot.id)).paused, false);
    });
});
