import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { externalizeResult } from '../src/results/file-objects.ts';
import { encodeResult } from '../shared/contracts/result-outbox.ts';
import { record } from '../shared/contracts/validation.ts';
import { RECOVERY_PREFIX, recoveryHash } from '../src/recovery/service.ts';
import { loadResult, markResultDelivered } from '../src/results/storage.ts';

async function fixture(t: TestContext, external = false) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_result_journal_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  if (external) {
    const bytes = new Map<string, Buffer>();
    store.artifactObjects = {
      location: 'test:journal:objects',
      async put(key, value) {
        bytes.set(key, Buffer.from(value));
      },
      async get(key) {
        const value = bytes.get(key);
        if (!value) throw new Error('Unavailable');
        return Buffer.from(value);
      },
      async delete(key) {
        bytes.delete(key);
      },
    };
  }
  let authorized = true;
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
      dispatch: async () => 'workflow',
      terminate: async () => {},
      assertMembership: async () => {
        if (!authorized) throw new Error('Membership revoked');
      },
    },
  );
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
  const bot = await store.createBot(
    { name: 'Journal fixture', enabledTools: ['skills_run', 'files'] },
    randomUUID(),
  );
  const created = await lab.submit(bot.id, 'Inspect a repository');
  await lab.pump(bot.id);
  const task = await store.task(created.id);
  assert.ok(task.attemptId);
  const identity = { attemptId: task.attemptId, executionId: 'worker-fixture' };
  await lab.claimRun(task.id, {
    ...identity,
    modelConfiguration: { provider: 'openai', model: 'fixture', protocolVersion: 1 },
  });
  const call = {
    type: 'tool_use',
    id: 'confirmed-command',
    name: 'run_command',
    input: { command: 'printf confirmed' },
  };
  const deliver = (value: Record<string, unknown>) =>
    lab.taskRecovery(task.id, { ...identity, ...value }, { deliveryVersion: 2 });
  const modelDelivery = randomUUID();
  await deliver({
    phase: 'begin',
    key: 'model:0',
    input: { prompt: 'fixture' },
    deliveryId: modelDelivery,
  });
  await deliver({
    phase: 'complete',
    key: 'model:0',
    result: {
      content: [{ type: 'text', text: 'Checking repository.' }, call],
      stop_reason: 'tool_use',
    },
    deliveryId: modelDelivery,
  });
  const deliveryId = randomUUID();
  await deliver({ phase: 'begin', key: 'tool:0:0', input: call, deliveryId });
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
  const result = {
    stdout: 'Confirmed repository output',
    stderr: '',
    exitCode: 0,
    files: [{ path: 'result.txt', base64: Buffer.from('confirmed file').toString('base64') }],
    outputs: [
      {
        name: 'result.txt',
        mime: 'text/plain',
        base64: Buffer.from('confirmed artifact').toString('base64'),
      },
    ],
  };
  const payload = external
    ? await externalizeResult(input.resultReservation, result, store.artifactObjects)
    : encodeResult(result);
  const digest = createHash('sha256').update(payload).digest('hex');
  await store.query(
    "UPDATE result_outbox SET payload=$2,digest=$3,ready_at=clock_timestamp()-interval '61 seconds' WHERE id=$1",
    [resultId, payload, digest],
  );
  const reference = { ...identity, callId: call.id, resultId, digest };
  const receipt = async () => record(await store.receipt(task.id, RECOVERY_PREFIX + 'tool:0:0'));
  return {
    store,
    lab,
    task,
    bot,
    identity,
    call,
    session,
    reference,
    deliveryId,
    deliver,
    receipt,
    revoke: () => {
      authorized = false;
    },
  };
}

for (const external of [false, true])
  void test(`outbox acknowledgement completes only its exact journal and late completion is idempotent (objects=${external})`, async (t) => {
    const f = await fixture(t, external);
    const before = await f.store.task(f.task.id);
    const first = await f.lab.skillResult(f.task.id, f.reference);
    assert.equal(first.applied, true);
    const receipt = await f.receipt();
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.deliveryId, f.deliveryId);
    assert.deepEqual(receipt.result, first.result);
    assert.equal(receipt.resultHash, recoveryHash(first.result));
    const after = await f.store.task(f.task.id);
    assert.equal(after.recovery?.pending, null);
    assert.equal(after.status, 'running');
    assert.equal(
      after.recovery?.bytes,
      before.recovery!.bytes + Buffer.byteLength(JSON.stringify(first.result)),
    );
    await f.deliver({
      phase: 'complete',
      key: 'tool:0:0',
      result: first.result,
      deliveryId: f.deliveryId,
    });
    await f.lab.skillResult(f.task.id, f.reference);
    assert.equal((await f.store.task(f.task.id)).recovery?.bytes, after.recovery?.bytes);
    assert.equal((await f.store.artifacts()).length, 1);
    assert.equal(
      (await f.lab.files.get(f.bot.id, 'result.txt')).content.toString(),
      'confirmed file',
    );
    await assert.rejects(
      f.deliver({
        phase: 'complete',
        key: 'tool:0:0',
        result: { stdout: 'changed' },
        deliveryId: f.deliveryId,
      }),
      /changed/,
    );
  });

void test('reconciliation heals an already-delivered completed result without repeating effects or queuing its failed task', async (t) => {
  const f = await fixture(t);
  const row = await loadResult(f.store, f.reference.resultId);
  assert.ok(row);
  const applied = await f.lab.skillFinish(f.task.id, {
    ...row.result,
    ...f.identity,
    callId: f.call.id,
  });
  await markResultDelivered(f.store, row.id);
  await f.lab.finishRun(f.task.id, {
    ...f.identity,
    error: true,
    text: 'lost journal acknowledgement',
  });
  assert.equal((await f.store.task(f.task.id)).recovery?.pending, 'tool:0:0');
  const chats = (await f.store.chats(f.bot.id)).length;
  await f.lab.reconcileSkillResults();
  await f.lab.reconcileSkillResults();
  const saved = await f.store.task(f.task.id);
  assert.equal(saved.status, 'failed');
  assert.equal(saved.recovery?.pending, null);
  assert.equal(saved.recovery?.status, 'active');
  const recovered = record((await f.receipt()).result);
  assert.partialDeepStrictEqual(recovered, applied);
  assert.equal(record(recovered.outputReference).resultId, row.id);
  assert.equal(record(recovered.outputReference).digest, row.digest);
  assert.equal((await f.store.artifacts()).length, 1);
  const updatedChats = await f.store.chats(f.bot.id);
  assert.equal(updatedChats.length, chats + 1);
  assert.match(saved.result ?? '', /saved command result is now confirmed/);
  assert.match(saved.result ?? '', /command was not run again/);
  const correction = updatedChats.find((chat) => chat.content === saved.result);
  assert.ok(correction);
  assert.equal(correction.kind, 'system');
  assert.equal(correction.taskId, f.task.id);
  assert.equal(correction.content.includes('Confirmed repository output'), false);
  assert.equal(correction.content.includes('```'), false);
  assert.ok(correction.content.length < 600);
  assert.equal((await f.store.bot(f.bot.id)).paused, true);
  await assert.rejects(
    f.lab.resumeTask(f.task.id, { revision: saved.recovery?.revision }),
    /sandbox/,
  );
});

void test('a late interrupted result resolves only its known journal intent to an inspectable reference without applying files', async (t) => {
  const f = await fixture(t);
  await f.lab.pause(f.bot.id);
  await f.lab.stop(f.session, false);
  await markResultDelivered(f.store, f.reference.resultId);
  const operation = await f.store.skillOperation(f.task.id, f.call.id);
  await f.store.saveSkillOperation({ ...operation, status: 'interrupted' });
  const chats = (await f.store.chats(f.bot.id)).length;
  await f.lab.reconcileSkillResults();
  await f.lab.reconcileSkillResults();
  const saved = await f.store.task(f.task.id),
    result = record((await f.receipt()).result);
  assert.equal(saved.status, 'interrupted');
  assert.equal(saved.recovery?.pending, null);
  assert.equal(result.resultId, f.reference.resultId);
  assert.equal(result.digest, f.reference.digest);
  assert.match(String(result.resultUrl), /\/api\/tasks\//);
  assert.match(String(result.error), /not applied/);
  assert.equal((await f.lab.files.list(f.bot.id)).files.length, 0);
  assert.equal((await f.store.artifacts()).length, 0);
  assert.equal((await f.store.bot(f.bot.id)).paused, true);
  assert.match(saved.result ?? '', /saved command result is now confirmed/);
  assert.match(saved.result ?? '', /Sandbox files were not applied/);
  assert.equal((await f.store.chats(f.bot.id)).length, chats + 1);
});

void test('a delivered result cannot correct uncertainty about a different pending operation', async (t) => {
  const f = await fixture(t, true);
  await markResultDelivered(f.store, f.reference.resultId);
  const task = await f.store.task(f.task.id);
  assert.ok(task.recovery);
  await f.store.saveTask({ ...task, recovery: { ...task.recovery, pending: 'tool:0:1' } });
  await f.lab.finishRun(f.task.id, { ...f.identity, error: true, text: 'Unconfirmed operation' });
  const before = await f.store.task(f.task.id);
  const chats = await f.store.chats(f.bot.id);
  const objects = f.store.artifactObjects;
  assert.ok(objects);
  const reads = t.mock.method(objects, 'get');
  await f.lab.reconcileSkillResults();
  await f.lab.reconcileSkillResults();
  assert.equal(reads.mock.callCount(), 0);
  const after = await f.store.task(f.task.id);
  assert.equal(after.result, before.result);
  assert.equal(after.recovery?.pending, 'tool:0:1');
  assert.equal(after.status, 'failed');
  assert.deepEqual(await f.store.chats(f.bot.id), chats);
  assert.equal((await f.receipt()).status, 'pending');
});

void test('wrong call, arguments, input hash or worker identity never clear an unrelated recovery intent', async (t) => {
  for (const mismatch of ['call', 'args', 'hash', 'worker', 'model-pending'] as const)
    await t.test(mismatch, async (child) => {
      const f = await fixture(child);
      if (mismatch === 'call' || mismatch === 'args') {
        const model = record(await f.store.receipt(f.task.id, RECOVERY_PREFIX + 'model:0'));
        const changed = {
          ...f.call,
          ...(mismatch === 'call'
            ? { id: 'another-call' }
            : { input: { command: 'another command' } }),
        };
        await f.store.putRecoveryReceipt(f.task.id, RECOVERY_PREFIX + 'model:0', {
          ...model,
          result: { content: [changed] },
        });
        if (mismatch === 'args')
          await f.store.putRecoveryReceipt(f.task.id, RECOVERY_PREFIX + 'tool:0:0', {
            ...(await f.receipt()),
            hash: recoveryHash(changed),
          });
      } else if (mismatch === 'model-pending') {
        const current = await f.store.task(f.task.id);
        assert.ok(current.recovery);
        await f.store.saveTask({
          ...current,
          recovery: { ...current.recovery, pending: 'model:1' },
        });
      } else
        await f.store.putRecoveryReceipt(f.task.id, RECOVERY_PREFIX + 'tool:0:0', {
          ...(await f.receipt()),
          ...(mismatch === 'hash' ? { hash: 'a'.repeat(64) } : { executionId: 'other-worker' }),
        });
      await f.lab.skillResult(f.task.id, f.reference);
      assert.equal(
        (await f.store.task(f.task.id)).recovery?.pending,
        mismatch === 'model-pending' ? 'model:1' : 'tool:0:0',
      );
      assert.equal((await f.receipt()).status, 'pending');
    });
});

void test('journal completion rollback leaves an applied result repairable and revoked scope cannot heal it', async (t) => {
  const f = await fixture(t);
  await f.store.query(
    `CREATE FUNCTION reject_tool_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.call_id='${RECOVERY_PREFIX}tool:0:0' AND NEW.json->>'status'='completed' THEN RAISE EXCEPTION 'fixture journal failure'; END IF; RETURN NEW; END $$`,
  );
  await f.store.query(
    'CREATE TRIGGER reject_tool_receipt BEFORE UPDATE ON receipts FOR EACH ROW EXECUTE FUNCTION reject_tool_receipt()',
  );
  await assert.rejects(f.lab.skillResult(f.task.id, f.reference), /fixture journal failure/);
  assert.equal((await f.receipt()).status, 'pending');
  assert.equal((await loadResult(f.store, f.reference.resultId))?.deliveredAt, null);
  assert.equal((await f.store.artifacts()).length, 1);
  await f.store.query('DROP TRIGGER reject_tool_receipt ON receipts');
  await f.lab.reconcileSkillResults();
  assert.equal((await f.receipt()).status, 'completed');
  assert.equal((await f.store.artifacts()).length, 1);
  f.revoke();
  await assert.rejects(f.lab.reconcileSkillResults(), /revoked/);
});
