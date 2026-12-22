import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { RECOVERY_PREFIX, RECOVERY_PAYLOAD_LIMIT } from '../src/recovery/service.ts';

async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_recovery_delivery_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const lab = await Lab.open(
    store,
    {
      modelProvider: 'openai',
      model: 'fixture',
      agentConfigured: true,
      publicUrl: 'https://example.test',
      port: 0,
      seconds: 600,
      bridgeSecret: 'fixture',
    },
    { dispatch: async () => 'workflow', terminate: async () => {} },
  );
  t.after(async () => {
    await lab.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const task = await lab.submit('scout', 'Durable result fixture');
  await lab.pump(task.botId);
  const started = await store.task(task.id);
  assert.ok(started.attemptId);
  const identity = { attemptId: started.attemptId, executionId: 'fixture-worker' };
  await lab.claimRun(task.id, {
    ...identity,
    modelConfiguration: { provider: 'openai', model: 'fixture', protocolVersion: 1 },
  });
  const deliver = (input: Record<string, unknown>, worker = identity) =>
    lab.atomic(async () => {
      const current = await lab.authorizeRun(task.id, worker);
      return lab.recovery.operate(current, input, { deliveryVersion: 2 });
    });
  return { store, lab, task, identity, deliver };
}
const deliveryId = randomUUID();
const begin = { phase: 'begin', key: 'model:0', deliveryId, input: { prompt: 'hello' } };
const result = { text: 'confirmed', usage: { tokens: 12 } };
const complete = { phase: 'complete', key: 'model:0', deliveryId, result };
const checkpoint = { turn: 1, messages: [], attachmentsLoaded: true };

void test('load advertises the versioned database-only receipt delivery capability', async (t) => {
  const { lab, task, identity } = await fixture(t);
  assert.deepEqual(await lab.taskRecovery(task.id, { ...identity, phase: 'load' }), {
    checkpoint: null,
    revision: 0,
    deliveryVersion: 2,
  });
});

void test('concurrent first begin deliveries reserve once and legacy pending begin remains unsafe', async (t) => {
  const { store, lab, task, identity, deliver } = await fixture(t);
  assert.deepEqual(await Promise.all([deliver(begin), deliver(begin)]), [
    { completed: false },
    { completed: false },
  ]);
  assert.equal((await store.task(task.id)).recovery?.operations, 1);
  assert.equal((await store.task(task.id)).recovery?.pending, begin.key);
  await assert.rejects(lab.taskRecovery(task.id, { ...identity, ...begin }), /uncertain/);
  await assert.rejects(deliver({ ...begin, input: { prompt: 'changed' } }), /input changed/);
  await assert.rejects(deliver(begin, { ...identity, executionId: 'other-worker' }), /no longer/);
});

void test('a legacy pending reservation cannot be upgraded into a retryable begin', async (t) => {
  const { store, lab, task, identity, deliver } = await fixture(t);
  assert.deepEqual(await lab.taskRecovery(task.id, { ...identity, ...begin }), {
    completed: false,
  });
  await assert.rejects(deliver(begin), /uncertain/);
  assert.equal((await store.task(task.id)).recovery?.operations, 1);
  assert.equal((await store.task(task.id)).recovery?.pending, begin.key);
});

void test('lost and concurrent complete responses replay exactly without counting journal bytes twice', async (t) => {
  const { store, task, deliver } = await fixture(t);
  await deliver(begin);
  assert.deepEqual(await Promise.all([deliver(complete), deliver(complete)]), [
    { ok: true },
    { ok: true },
  ]);
  assert.deepEqual(await deliver(complete), { ok: true });
  assert.deepEqual(
    await deliver({ ...complete, result: { usage: { tokens: 12 }, text: 'confirmed' } }),
    { ok: true },
  );
  const state = (await store.task(task.id)).recovery;
  assert.equal(state?.bytes, Buffer.byteLength(JSON.stringify(result)));
  assert.equal(state?.operations, 1);
  assert.equal(state?.pending, null);
  await assert.rejects(
    deliver({ ...complete, result: { ...result, text: 'changed' } }),
    /changed|match/,
  );
  assert.equal((await store.task(task.id)).recovery?.bytes, state?.bytes);
});

void test('checkpoint deliveries replay the same revision and reject stale payloads or owners', async (t) => {
  const { store, task, identity, deliver } = await fixture(t);
  const request = { phase: 'checkpoint', revision: 0, checkpoint };
  assert.deepEqual(await Promise.all([deliver(request), deliver(request)]), [
    { revision: 1 },
    { revision: 1 },
  ]);
  assert.deepEqual(await deliver(request), { revision: 1 });
  await assert.rejects(
    deliver({ ...request, checkpoint: { ...checkpoint, turn: 2 } }),
    /stale|changed|match/,
  );
  await assert.rejects(deliver(request, { ...identity, attemptId: 'old-attempt' }), /no longer/);
  assert.equal((await store.task(task.id)).recovery?.revision, 1);
  await deliver({ ...request, revision: 1, checkpoint: { ...checkpoint, turn: 2 } });
  await assert.rejects(deliver(request), /stale/);
});

void test('replaying old acknowledgements never clears a later pending operation', async (t) => {
  const { store, task, deliver } = await fixture(t);
  await deliver(begin);
  await deliver(complete);
  const request = { phase: 'checkpoint', revision: 0, checkpoint };
  await deliver(request);
  const next = {
    phase: 'begin',
    key: 'tool:1:0',
    deliveryId: randomUUID(),
    input: { command: 'effect' },
  };
  await deliver(next);
  assert.deepEqual(await deliver(complete), { ok: true });
  assert.deepEqual(await deliver(request), { revision: 1 });
  const state = (await store.task(task.id)).recovery;
  assert.equal(state?.pending, next.key);
  assert.equal(state?.operations, 2);
  assert.equal(state?.bytes, Buffer.byteLength(JSON.stringify(result)));
  assert.equal(state?.revision, 1);
});

void test('completed delivery is still bound to the current task execution and cannot claim a foreign pending reservation', async (t) => {
  const { store, task, identity, deliver } = await fixture(t);
  await deliver(begin);
  await deliver(complete);
  await store.saveTask({ ...(await store.task(task.id)), executionId: 'new-worker' });
  await assert.rejects(deliver(complete), /no longer/);
  await assert.rejects(deliver(complete, { ...identity, executionId: 'new-worker' }), /stale/);
  await deliver(
    { phase: 'begin', key: 'tool:0:0', deliveryId, input: { command: 'effect' } },
    { ...identity, executionId: 'new-worker' },
  );
  await store.saveTask({ ...(await store.task(task.id)), executionId: 'third-worker' });
  await assert.rejects(
    deliver(
      { phase: 'begin', key: 'tool:0:0', deliveryId, input: { command: 'effect' } },
      { ...identity, executionId: 'third-worker' },
    ),
    /uncertain|stale/,
  );
});

void test('receipt write failure rolls back completion and quota, and oversized results leave pending intent', async (t) => {
  const { store, task, deliver } = await fixture(t);
  await deliver(begin);
  const save = store.saveTask.bind(store);
  store.saveTask = async (value) => {
    const saved = await save(value);
    if (value.recovery?.pending === null) throw new Error('Injected recovery metadata failure');
    return saved;
  };
  await assert.rejects(deliver(complete), /Injected recovery metadata failure/);
  const receipt = await store.receipt<{ status: string }>(task.id, RECOVERY_PREFIX + begin.key);
  assert.equal(receipt?.status, 'pending');
  assert.equal((await store.task(task.id)).recovery?.bytes, 0);
  store.saveTask = save;
  await assert.rejects(
    deliver({ ...complete, result: 'x'.repeat(RECOVERY_PAYLOAD_LIMIT) }),
    /storage limit/,
  );
  assert.equal((await store.task(task.id)).recovery?.pending, begin.key);
  assert.deepEqual(await deliver(complete), { ok: true });
});

void test('fresh invocation cannot reuse the same worker pending reservation after execution failed', async (t) => {
  const { store, task, deliver } = await fixture(t);
  await deliver(begin);
  await assert.rejects(deliver({ ...begin, deliveryId: randomUUID() }), /uncertain|stale/);
  await assert.rejects(deliver({ ...complete, deliveryId: randomUUID() }), /stale/);
  assert.equal((await store.task(task.id)).recovery?.pending, begin.key);
  assert.deepEqual(await deliver(begin), { completed: false });
  await deliver(complete);
  await assert.rejects(deliver({ ...complete, deliveryId: randomUUID() }), /stale/);
  assert.deepEqual(await deliver({ ...begin, deliveryId: randomUUID() }), {
    completed: true,
    result,
  });
});
