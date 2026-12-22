import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Lab } from '../src/lab.ts';
import { Store } from '../src/store.ts';
import { encodeRecoveryPayload } from '../shared/contracts/recovery-payload.ts';
import { record } from '../shared/contracts/validation.ts';
import { loadRecoveryPayload } from '../src/results/journal-storage.ts';
import { RECOVERY_PREFIX, recoveryHash } from '../src/recovery/service.ts';

async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_recovery_payload_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  let store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  let authorized = true;
  let dispatches = 0;
  const config = {
    modelProvider: 'openai' as const,
    model: 'fixture',
    agentConfigured: true,
    seconds: 900,
    port: 0,
    publicUrl: 'https://example.test',
    bridgeSecret: 'fixture',
    durableResultStorage: true,
  };
  const deps = {
    dispatch: async () => {
      dispatches += 1;
      return 'workflow';
    },
    terminate: async () => {},
    assertMembership: async () => {
      if (!authorized) throw new Error('Membership revoked');
    },
  };
  let lab = await Lab.open(store, config, deps);
  t.after(async () => {
    authorized = true;
    try {
      await lab.close();
    } finally {
      await store.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
  const createTask = async () => {
    const bot = await store.createBot({ name: 'Recovery fixture' }, randomUUID());
    const created = await lab.submit(bot.id, 'Inspect the repository');
    await lab.pump(bot.id);
    const task = await store.task(created.id);
    assert.ok(task.attemptId);
    const identity = { attemptId: task.attemptId, executionId: randomUUID() };
    await lab.claimRun(task.id, {
      ...identity,
      modelConfiguration: { provider: 'openai', model: 'fixture', protocolVersion: 1 },
    });
    return { bot, task, identity };
  };
  const initial = await createTask();
  const requests: Record<string, unknown>[] = [];
  const callback = async (input: Record<string, unknown>) => {
    requests.push(input);
    return lab.taskRecoveryPayload(initial.task.id, { ...initial.identity, ...input });
  };
  const prepare = async (payload: Record<string, unknown>) => {
    const encoded = encodeRecoveryPayload(payload);
    const digest = createHash('sha256').update(encoded).digest('hex');
    const reservation = { version: 1, id: randomUUID(), token: randomBytes(32).toString('hex') };
    const reserve = {
      phase: 'reserve',
      reservation,
      digest,
      bytes: Buffer.byteLength(encoded),
      payloadPhase: payload.phase,
    };
    await callback(reserve);
    // Simulate the private database writer; full bodies never enter the HTTP callback input.
    await store.query(
      'UPDATE recovery_payloads SET payload=$2,ready_at=clock_timestamp() WHERE id=$1',
      [reservation.id, encoded],
    );
    return {
      id: reservation.id,
      reserve,
      apply: { phase: 'apply', payloadId: reservation.id, digest },
    };
  };
  return {
    ...initial,
    createTask,
    callback,
    prepare,
    requests,
    get lab() {
      return lab;
    },
    get store() {
      return store;
    },
    get dispatches() {
      return dispatches;
    },
    revoke: () => {
      authorized = false;
    },
    restart: async () => {
      await lab.close();
      await store.close();
      store = await Store.open(url, { schema });
      lab = await Lab.open(store, config, deps);
    },
  };
}

void test('private journal transport retries reserve and lost begin/complete/checkpoint acknowledgements exactly once', async (t) => {
  const f = await fixture(t);
  const secretSource = 'PRIVATE_SOURCE_ONLY_IN_DATABASE_' + 'repository source\n'.repeat(900);
  const deliveryId = randomUUID();
  const begin = await f.prepare({
    phase: 'begin',
    key: 'model:0',
    input: { history: secretSource },
    deliveryId,
  });
  assert.deepEqual(await f.callback(begin.reserve), { reserved: true });
  assert.deepEqual(await f.callback(begin.apply), { completed: false });
  assert.deepEqual(await f.callback(begin.apply), { completed: false });
  assert.equal((await f.store.task(f.task.id)).recovery?.operations, 1);
  const result = { content: [{ type: 'text', text: secretSource }], stop_reason: 'end_turn' };
  const complete = await f.prepare({ phase: 'complete', key: 'model:0', result, deliveryId });
  await f.callback(complete.apply);
  const once = await f.store.task(f.task.id);
  await f.callback(complete.apply);
  assert.equal((await f.store.task(f.task.id)).recovery?.bytes, once.recovery?.bytes);
  assert.equal(once.recovery?.pending, null);
  const receipt = record(await f.store.receipt(f.task.id, RECOVERY_PREFIX + 'model:0'));
  assert.deepEqual(receipt.result, result);
  assert.equal(receipt.resultHash, recoveryHash(result));
  const checkpoint = {
    turn: 1,
    messages: [{ role: 'assistant', content: secretSource }],
    attachmentsLoaded: true,
  };
  const saved = await f.prepare({ phase: 'checkpoint', revision: 0, checkpoint });
  assert.deepEqual(await f.callback(saved.apply), { revision: 1 });
  assert.deepEqual(await f.callback(saved.apply), { revision: 1 });
  assert.equal((await f.store.task(f.task.id)).recovery?.revision, 1);
  for (const row of [begin, complete, saved])
    assert.ok((await loadRecoveryPayload(f.store, row.id))?.appliedAt);
  const [{ count }] = await f.store.query<{ count: number }>(
    'SELECT count(*)::integer AS count FROM recovery_payloads',
  );
  assert.equal(count, 3);
  for (const request of f.requests) {
    assert.ok(Buffer.byteLength(JSON.stringify(request)) < 1024);
    assert.equal(JSON.stringify(request).includes('PRIVATE_SOURCE_ONLY_IN_DATABASE_'), false);
    assert.equal('input' in request || 'result' in request || 'checkpoint' in request, false);
  }
});

void test('journal callback rejects changed reservations, forged references, worker and workspace mismatches, and inline bodies', async (t) => {
  const f = await fixture(t);
  const saved = await f.prepare({
    phase: 'begin',
    key: 'model:0',
    input: 'original',
    deliveryId: randomUUID(),
  });
  await assert.rejects(f.callback({ ...saved.reserve, bytes: saved.reserve.bytes + 1 }), /changed/);
  await assert.rejects(
    f.callback({
      ...saved.reserve,
      reservation: { ...saved.reserve.reservation, token: 'a'.repeat(64) },
    }),
    /changed/,
  );
  await assert.rejects(f.callback({ ...saved.apply, digest: '0'.repeat(64) }), /another execution/);
  await assert.rejects(
    f.callback({ ...saved.apply, executionId: 'foreign-worker' }),
    /no longer owns/,
  );
  await assert.rejects(
    f.callback({
      ...saved.reserve,
      reservation: { ...saved.reserve.reservation, workspaceId: 'foreign-workspace' },
    }),
    /workspace mismatch/,
  );
  for (const extra of [
    { input: 'source' },
    { result: 'output' },
    { checkpoint: {} },
    { authorization: {} },
  ])
    await assert.rejects(f.callback({ ...saved.apply, ...extra }), /references only/);
  const other = await f.createTask();
  await assert.rejects(
    f.lab.taskRecoveryPayload(other.task.id, { ...other.identity, ...saved.apply }),
    /another execution/,
  );
  assert.equal((await f.store.task(f.task.id)).recovery?.operations, 0);
  assert.equal((await loadRecoveryPayload(f.store, saved.id))?.appliedAt, null);
  f.revoke();
  await assert.rejects(f.callback(saved.apply), /Membership revoked/);
});

void test('stored payloads cannot override worker authorization and a failed apply rolls back its applied marker', async (t) => {
  const f = await fixture(t);
  const malicious = await f.prepare({
    phase: 'begin',
    key: 'model:0',
    input: 'source',
    deliveryId: randomUUID(),
    executionId: 'foreign',
  });
  await assert.rejects(f.callback(malicious.apply), /Invalid stored/);
  assert.equal((await loadRecoveryPayload(f.store, malicious.id))?.appliedAt, null);
  const deliveryId = randomUUID();
  const begin = await f.prepare({ phase: 'begin', key: 'model:0', input: 'source', deliveryId });
  await f.callback(begin.apply);
  const complete = await f.prepare({
    phase: 'complete',
    key: 'model:0',
    result: { text: 'saved' },
    deliveryId,
  });
  await f.store
    .query(`CREATE FUNCTION reject_payload_marker() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.applied_at IS NOT NULL THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$`);
  await f.store.query(
    'CREATE TRIGGER reject_marker BEFORE UPDATE ON recovery_payloads FOR EACH ROW EXECUTE FUNCTION reject_payload_marker()',
  );
  await assert.rejects(f.callback(complete.apply), /fixture failure/);
  assert.equal((await f.store.task(f.task.id)).recovery?.pending, 'model:0');
  assert.equal(
    record(await f.store.receipt(f.task.id, RECOVERY_PREFIX + 'model:0')).status,
    'pending',
  );
  await f.store.query('DROP TRIGGER reject_marker ON recovery_payloads');
  await f.callback(complete.apply);
  assert.equal((await f.store.task(f.task.id)).recovery?.pending, null);
});

void test('cold reconciliation completes a saved model result without replaying the model or dispatching the failed task', async (t) => {
  const f = await fixture(t);
  const deliveryId = randomUUID();
  const begin = await f.prepare({ phase: 'begin', key: 'model:0', input: 'source', deliveryId });
  await f.callback(begin.apply);
  const result = {
    content: [{ type: 'text', text: 'Confirmed response' }],
    stop_reason: 'end_turn',
  };
  const complete = await f.prepare({ phase: 'complete', key: 'model:0', result, deliveryId });
  await f.lab.finishRun(f.task.id, {
    ...f.identity,
    error: true,
    text: 'lost all callback acknowledgements',
  });
  await f.restart();
  assert.equal((await f.store.task(f.task.id)).recovery?.status, 'blocked');
  const dispatches = f.dispatches;
  await f.lab.reconcileRecoveryPayloads();
  await f.lab.reconcileRecoveryPayloads();
  const task = await f.store.task(f.task.id);
  assert.equal(task.status, 'failed');
  assert.equal(task.recovery?.pending, null);
  assert.equal(task.recovery?.status, 'active');
  assert.equal(f.dispatches, dispatches);
  assert.equal((await f.store.bot(f.bot.id)).paused, true);
  assert.deepEqual(
    record(await f.store.receipt(f.task.id, RECOVERY_PREFIX + 'model:0')).result,
    result,
  );
  assert.ok((await loadRecoveryPayload(f.store, complete.id))?.appliedAt);
});

void test('checkpoint reconciliation stores confirmed history but never applies an unacknowledged begin or resumes work', async (t) => {
  const f = await fixture(t);
  const begin = await f.prepare({
    phase: 'begin',
    key: 'model:0',
    input: 'not dispatched',
    deliveryId: randomUUID(),
  });
  const saved = await f.prepare({
    phase: 'checkpoint',
    revision: 0,
    checkpoint: {
      turn: 0,
      messages: [{ role: 'user', content: 'saved history' }],
      attachmentsLoaded: true,
    },
  });
  await f.lab.finishRun(f.task.id, { ...f.identity, error: true, text: 'callback unavailable' });
  await f.restart();
  const dispatches = f.dispatches;
  await f.lab.reconcileRecoveryPayloads();
  assert.equal((await f.store.task(f.task.id)).recovery?.revision, 1);
  assert.equal((await f.store.task(f.task.id)).status, 'failed');
  assert.equal((await f.store.task(f.task.id)).recovery?.operations, 0);
  assert.equal((await loadRecoveryPayload(f.store, begin.id))?.appliedAt, null);
  assert.ok((await loadRecoveryPayload(f.store, saved.id))?.appliedAt);
  assert.equal(f.dispatches, dispatches);
  assert.equal((await f.store.bot(f.bot.id)).paused, true);
});

void test('reconciliation retains pending guards for foreign identities, unrelated completions, and revoked membership', async (t) => {
  for (const mismatch of ['worker', 'scope', 'delivery', 'pending'] as const)
    await t.test(mismatch, async (subtest) => {
      const f = await fixture(subtest);
      const deliveryId = randomUUID();
      const begin = await f.prepare({
        phase: 'begin',
        key: 'model:0',
        input: 'source',
        deliveryId,
      });
      await f.callback(begin.apply);
      const complete = await f.prepare({
        phase: 'complete',
        key: 'model:0',
        result: { text: 'saved' },
        deliveryId: mismatch === 'delivery' ? randomUUID() : deliveryId,
      });
      await f.lab.finishRun(f.task.id, {
        ...f.identity,
        error: true,
        text: 'callback unavailable',
      });
      await f.restart();
      const task = await f.store.task(f.task.id);
      assert.ok(task.recovery);
      await f.store.saveTask({
        ...task,
        ...(mismatch === 'worker' ? { executionId: 'new-worker' } : {}),
        ...(mismatch === 'scope'
          ? {
              authorization: { userId: 'foreign', workspaceId: 'foreign', authorizationVersion: 1 },
            }
          : {}),
        recovery: { ...task.recovery, ...(mismatch === 'pending' ? { pending: 'tool:0:0' } : {}) },
      });
      const expected = (await f.store.task(f.task.id)).recovery?.pending;
      await f.lab.reconcileRecoveryPayloads();
      assert.equal((await f.store.task(f.task.id)).recovery?.pending, expected);
      assert.equal((await f.store.task(f.task.id)).recovery?.status, 'blocked');
      assert.equal((await loadRecoveryPayload(f.store, complete.id))?.appliedAt, null);
      f.revoke();
      await assert.rejects(f.lab.reconcileRecoveryPayloads(), /Membership revoked/);
    });
});
