import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { externalizeResult } from '../src/results/file-objects.ts';
import type { ArtifactObjects } from '../src/storage/artifact-objects.ts';
import type { ResultReservation } from '../shared/contracts/result-outbox.ts';
import { encodeResult } from '../shared/contracts/result-outbox.ts';
import { loadResult } from '../src/results/storage.ts';
import { createApp } from '../src/server.ts';
import { once } from 'node:events';
import { record } from '../shared/contracts/validation.ts';

async function fixture(t: TestContext, external = false) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_runtime_outbox_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const objectBytes = new Map<string, Buffer>();
  const objects: ArtifactObjects = {
    location: 'test:runtime:outbox',
    async put(key, bytes) {
      objectBytes.set(key, Buffer.from(bytes));
    },
    async get(key) {
      const bytes = objectBytes.get(key);
      if (!bytes) throw new Error('Unavailable');
      return Buffer.from(bytes);
    },
    async delete(key) {
      objectBytes.delete(key);
    },
  };
  if (external) store.artifactObjects = objects;
  let preparedReservation: ResultReservation | undefined;
  let authorized = true;
  const terminated: string[] = [];
  const config = {
    agentConfigured: true,
    seconds: 900,
    port: 0,
    publicUrl: 'https://example.test',
    bridgeSecret: 'fixture',
    durableResultStorage: true,
  };
  const deps = {
    dispatch: async () => 'workflow',
    terminate: async (id: string) => {
      terminated.push(id);
    },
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
  const bot = await store.createBot(
    { name: 'Outbox fixture', enabledTools: ['skills_run', 'files'] },
    randomUUID(),
  );
  const task = await lab.submit(bot.id, 'Run a command');
  await lab.pump(bot.id);
  const pending = await store.task(task.id);
  assert.ok(pending.attemptId);
  const identity = { attemptId: pending.attemptId, executionId: 'fixture-worker' };
  await lab.claimRun(task.id, identity);
  const call = {
    ...identity,
    callId: 'command',
    name: 'run_command',
    args: { command: 'printf confirmed' },
  };
  const started = await lab.skillStart(task.id, call);
  await lab.requestWorkspace(task.id, {
    ...identity,
    callId: call.callId,
    reason: 'Requested command',
  });
  const session = lab.desktop(bot.id);
  assert.ok(session);
  session.sandboxId = 'sandbox-fixture';
  session.workspaceReady = true;
  const prepare = async () => {
    const prepared = await lab.skillInput(task.id, { ...call, resultStorageVersion: 1 });
    preparedReservation = prepared.resultReservation;
    return prepared;
  };
  const persist = async (
    resultId: string,
    payload: unknown = {
      stdout: 'confirmed output',
      stderr: '',
      exitCode: 0,
      files: [{ path: 'result.txt', base64: Buffer.from('new durable file').toString('base64') }],
      outputs: [
        {
          name: 'output.txt',
          mime: 'text/plain',
          base64: Buffer.from('output artifact').toString('base64'),
        },
      ],
    },
  ) => {
    const bytes = external
        ? await externalizeResult(preparedReservation!, payload, objects)
        : encodeResult(payload),
      digest = createHash('sha256').update(bytes).digest('hex');
    // Storage capability permissions and immutable write retries are tested at the writer boundary.
    await store.query(
      'UPDATE result_outbox SET payload=$2,digest=$3,ready_at=clock_timestamp() WHERE id=$1',
      [resultId, bytes, digest],
    );
    return { ...identity, callId: call.callId, resultId, digest };
  };
  return {
    store,
    get lab() {
      return lab;
    },
    bot,
    task,
    identity,
    call,
    session,
    started,
    prepare,
    persist,
    terminated,
    objectBytes,
    objects,
    revoke: () => {
      authorized = false;
    },
    restart: async () => {
      lab = await Lab.open(store, config, deps);
      return lab;
    },
  };
}

void test('durable result reservation is required before marking an operation running', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.started, {
    completed: false,
    acknowledgementVersion: 1,
    resultStorageVersion: 1,
  });
  await assert.rejects(f.lab.skillInput(f.task.id, f.call), /support durable/);
  assert.equal((await f.store.skillOperation(f.task.id, f.call.callId)).status, 'reserved');
  assert.equal(f.session.skillBusy, null);
  const prepared = await f.prepare();
  assert.ok(prepared.resultReservation);
  assert.equal(
    (await f.store.skillOperation(f.task.id, f.call.callId)).resultId,
    prepared.resultReservation.id,
  );
  assert.equal((await f.store.skillOperation(f.task.id, f.call.callId)).status, 'running');
  assert.equal(await loadResult(f.store, prepared.resultReservation.id), null);
});

void test('versioned result reference applies once with no normal chat spam and survives duplicate callbacks', async (t) => {
  const f = await fixture(t),
    prepared = await f.prepare();
  assert.ok(prepared.resultReservation);
  const reference = await f.persist(prepared.resultReservation.id);
  const before = (await f.store.chats(f.bot.id)).length;
  const [first, duplicate] = await Promise.all([
    f.lab.skillResult(f.task.id, reference),
    f.lab.skillResult(f.task.id, reference),
  ]);
  assert.equal(first.applied, true);
  assert.deepEqual(duplicate, first);
  assert.equal((await f.store.artifacts()).length, 1);
  assert.equal(
    (await f.lab.files.get(f.bot.id, 'result.txt')).content.toString(),
    'new durable file',
  );
  assert.equal((await f.store.chats(f.bot.id)).length, before + 1); // Existing output artifact announcement only.
  assert.equal(f.session.skillBusy, null);
  assert.ok((await loadResult(f.store, reference.resultId))?.deliveredAt);
  assert.equal(
    (await f.lab.savedSkillResult(f.task.id, reference.resultId)).digest,
    reference.digest,
  );
  assert.deepEqual(f.terminated, []);
});

void test('background recovery applies a saved result once after callback loss without executing a command', async (t) => {
  const f = await fixture(t),
    prepared = await f.prepare();
  assert.ok(prepared.resultReservation);
  const reference = await f.persist(prepared.resultReservation.id);
  await f.store.query(
    "UPDATE result_outbox SET ready_at=clock_timestamp()-interval '61 seconds' WHERE id=$1",
    [reference.resultId],
  );
  await f.lab.reconcileSkillResults();
  await f.lab.reconcileSkillResults();
  assert.equal((await f.store.artifacts()).length, 1);
  assert.equal((await f.store.skillOperation(f.task.id, f.call.callId)).status, 'completed');
  const recovered = (await f.store.chats(f.bot.id)).filter((message) =>
    message.content.includes('View saved result'),
  );
  assert.equal(recovered.length, 1);
  assert.match(recovered[0]!.content, /confirmed output/);
  assert.match(recovered[0]!.content, new RegExp(reference.resultId));
  assert.deepEqual(f.terminated, []);
});

for (const interrupted of ['shutdown', 'cold-restart'] as const) {
  void test(`${interrupted} retains late results without applying stale files or clearing replacement fences`, async (t) => {
    const f = await fixture(t),
      prepared = await f.prepare();
    assert.ok(prepared.resultReservation);
    await f.lab.files.write(f.bot.id, 'existing.txt', Buffer.from('keep current files'), null);
    if (interrupted === 'shutdown') {
      await f.lab.pause(f.bot.id);
      await f.lab.stop(f.session, false);
    } else await f.restart();
    const reference = await f.persist(prepared.resultReservation.id);
    const session = f.lab.sessions.get(f.session.id);
    assert.ok(session);
    session.skillBusy = { taskId: 'replacement-task', callId: 'replacement-command' };
    await f.lab.reconcileSkillResults();
    await f.lab.reconcileSkillResults();
    assert.equal((await f.store.artifacts()).length, 0);
    assert.equal((await f.lab.files.list(f.bot.id)).files.length, 1);
    assert.equal(
      (await f.lab.files.get(f.bot.id, 'existing.txt')).content.toString(),
      'keep current files',
    );
    assert.deepEqual(session.skillBusy, {
      taskId: 'replacement-task',
      callId: 'replacement-command',
    });
    const recovered = (await f.store.chats(f.bot.id)).filter((message) =>
      message.content.includes('View saved result'),
    );
    assert.equal(recovered.length, 1);
    assert.match(recovered[0]!.content, /Sandbox files were not applied/);
    assert.equal(
      (await f.lab.savedSkillResult(f.task.id, reference.resultId)).result.stdout,
      'confirmed output',
    );
    assert.ok((await loadResult(f.store, reference.resultId))?.deliveredAt);
    assert.notEqual((await f.store.task(f.task.id)).status, 'running');
  });
}

void test('revoked membership and stale callback identities cannot expose or apply a saved result', async (t) => {
  const f = await fixture(t),
    prepared = await f.prepare();
  assert.ok(prepared.resultReservation);
  const reference = await f.persist(prepared.resultReservation.id);
  await assert.rejects(
    f.lab.skillResult(f.task.id, { ...reference, executionId: 'foreign' }),
    /stale/,
  );
  await assert.rejects(
    f.lab.skillResult(f.task.id, { ...reference, digest: 'a'.repeat(64) }),
    /digest/,
  );
  await assert.rejects(
    f.lab.skillResult(f.task.id, { ...reference, stdout: 'injected result' }),
    /reference only/,
  );
  await assert.rejects(f.lab.savedSkillResult(randomUUID(), reference.resultId));
  f.revoke();
  await assert.rejects(f.lab.skillResult(f.task.id, reference), /revoked/);
  await assert.rejects(f.lab.savedSkillResult(f.task.id, reference.resultId), /revoked/);
  await assert.rejects(f.lab.reconcileSkillResults(), /revoked/);
  assert.equal((await f.store.artifacts()).length, 0);
  assert.equal((await loadResult(f.store, reference.resultId))?.deliveredAt, null);
  assert.deepEqual(f.session.skillBusy, { taskId: f.task.id, callId: f.call.callId });
});

void test('a result remains undelivered and readable when publishing its recovery link rolls back', async (t) => {
  const f = await fixture(t),
    prepared = await f.prepare();
  assert.ok(prepared.resultReservation);
  await f.lab.pause(f.bot.id);
  const reference = await f.persist(prepared.resultReservation.id);
  await f.store.query(
    `CREATE FUNCTION reject_recovered_chat() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.json->>'content' LIKE '%View saved result%' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$`,
  );
  await f.store.query(
    'CREATE TRIGGER reject_recovered_chat BEFORE INSERT ON chats FOR EACH ROW EXECUTE FUNCTION reject_recovered_chat()',
  );
  await assert.rejects(f.lab.skillResult(f.task.id, reference), /fixture failure/);
  assert.equal((await loadResult(f.store, reference.resultId))?.deliveredAt, null);
  assert.equal(
    (await f.lab.savedSkillResult(f.task.id, reference.resultId)).result.stdout,
    'confirmed output',
  );
  await f.store.query('DROP TRIGGER reject_recovered_chat ON chats');
  await f.lab.reconcileSkillResults();
  assert.ok((await loadResult(f.store, reference.resultId))?.deliveredAt);
});

void test('unavailable and malformed pending rows cannot starve a later valid result', async (t) => {
  const f = await fixture(t),
    prepared = await f.prepare();
  assert.ok(prepared.resultReservation);
  const validId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  await f.store.query('UPDATE result_outbox SET id=$2 WHERE id=$1', [
    prepared.resultReservation.id,
    validId,
  ]);
  const operation = await f.store.skillOperation(f.task.id, f.call.callId);
  await f.store.saveSkillOperation({ ...operation, resultId: validId });
  const reference = await f.persist(validId);
  await f.store.query(
    "UPDATE result_outbox SET ready_at=clock_timestamp()-interval '61 seconds' WHERE id=$1",
    [validId],
  );
  const [original] = await f.store.query<{ identity: unknown; token_hash: string }>(
    'SELECT identity,token_hash FROM result_outbox WHERE id=$1',
    [validId],
  );
  assert.ok(original);
  for (let index = 0; index < 26; index++) {
    const id = `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`;
    const payload =
      index === 0 ? '{invalid-json' : encodeResult({ stdout: 'unavailable old result' });
    const digest = createHash('sha256').update(payload).digest('hex');
    await f.store.query(
      'INSERT INTO result_outbox(id,task_id,identity,token_hash,payload,digest) VALUES($1,$2,$3,$4,$5,$6)',
      [id, f.task.id, original.identity, original.token_hash, payload, digest],
    );
  }
  await f.lab.reconcileSkillResults();
  assert.equal((await loadResult(f.store, validId))?.deliveredAt, null);
  await f.lab.reconcileSkillResults();
  assert.ok((await loadResult(f.store, validId))?.deliveredAt);
  assert.equal((await f.lab.savedSkillResult(f.task.id, validId)).digest, reference.digest);
  const [remaining] = await f.store.query<{ count: string }>(
    'SELECT count(*) FROM result_outbox WHERE delivered_at IS NULL',
  );
  assert.equal(remaining?.count, '26');
});

void test('reservation and running transition roll back together and not-executed cleanup releases the original fence', async (t) => {
  const f = await fixture(t);
  await f.store.query(
    `CREATE FUNCTION reject_running_skill() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.json->>'status'='running' THEN RAISE EXCEPTION 'fixture reservation rollback'; END IF; RETURN NEW; END $$`,
  );
  await f.store.query(
    'CREATE TRIGGER reject_running_skill BEFORE UPDATE ON skill_operations FOR EACH ROW EXECUTE FUNCTION reject_running_skill()',
  );
  await assert.rejects(f.prepare(), /fixture reservation rollback/);
  const [rows] = await f.store.query<{ count: string }>('SELECT count(*) FROM result_outbox');
  assert.equal(rows?.count, '0');
  assert.equal((await f.store.skillOperation(f.task.id, f.call.callId)).status, 'reserved');
  await f.lab.finishRun(f.task.id, {
    ...f.identity,
    error: true,
    resultFailure: { callId: f.call.callId, state: 'not_executed' },
  });
  assert.equal(f.session.skillBusy, null);
  assert.deepEqual(f.terminated, []);
});

void test('normal callback wins its grace period without a recovery chat race', async (t) => {
  const f = await fixture(t),
    prepared = await f.prepare();
  assert.ok(prepared.resultReservation);
  const reference = await f.persist(prepared.resultReservation.id);
  await f.lab.reconcileSkillResults();
  assert.equal((await loadResult(f.store, reference.resultId))?.deliveredAt, null);
  await Promise.all([f.lab.skillResult(f.task.id, reference), f.lab.reconcileSkillResults()]);
  assert.equal((await f.store.artifacts()).length, 1);
  assert.equal(
    (await f.store.chats(f.bot.id)).filter((message) =>
      message.content.includes('View saved result'),
    ).length,
    0,
  );
});

void test('saved result downloads require operator authentication and remain task-bound', async (t) => {
  const f = await fixture(t),
    prepared = await f.prepare();
  assert.ok(prepared.resultReservation);
  const reference = await f.persist(prepared.resultReservation.id);
  await f.lab.pause(f.bot.id);
  const app = await createApp(
    {
      port: 0,
      seconds: 900,
      publicUrl: 'https://example.test',
      bridgeSecret: 'fixture',
      agentConfigured: true,
      durableResultStorage: true,
    },
    {
      dispatch: async () => 'workflow',
      terminate: async () => {},
      authenticate: (req) =>
        req.headers.authorization === 'Bearer operator-fixture'
          ? { id: 'operator', expiresAt: Date.now() + 60000 }
          : null,
    },
    f.store,
  );
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const base = `http://127.0.0.1:${address.port}`;
    const path = `/api/tasks/${f.task.id}/results/${reference.resultId}`;
    const unauthorized = await fetch(base + path);
    assert.equal(unauthorized.status, 401);
    await unauthorized.body?.cancel();
    const response = await fetch(base + path, {
      headers: { authorization: 'Bearer operator-fixture' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-disposition') ?? '', /attachment/);
    const payload: unknown = await response.json();
    assert.equal(record(record(payload).result).stdout, 'confirmed output');
    const foreign = await fetch(`${base}/api/tasks/${randomUUID()}/results/${reference.resultId}`, {
      headers: { authorization: 'Bearer operator-fixture' },
    });
    assert.notEqual(foreign.status, 200);
    await foreign.body?.cancel();
  } finally {
    await app.close();
  }
});

void test('saved-result finish metadata keeps a download link while not-executed releases only its own fence', async (t) => {
  for (const state of ['saved', 'not_executed'] as const)
    await t.test(state, async (child) => {
      const f = await fixture(child),
        prepared = await f.prepare();
      assert.ok(prepared.resultReservation);
      const reference =
        state === 'saved' ? await f.persist(prepared.resultReservation.id) : undefined;
      await f.lab.finishRun(f.task.id, {
        ...f.identity,
        error: true,
        text: 'ignored worker text',
        resultFailure: {
          callId: f.call.callId,
          state,
          resultId: prepared.resultReservation.id,
          ...(reference ? { digest: reference.digest } : {}),
        },
      });
      const finished = await f.store.task(f.task.id);
      assert.equal(finished.status, 'failed');
      assert.match(finished.result ?? '', state === 'saved' ? /View saved result/ : /did not start.*Nothing ran/);
      assert.equal(f.session.stopped, false);
      if (state === 'not_executed') assert.equal(f.session.skillBusy, null);
      assert.deepEqual(f.terminated, []);
    });
});

for (const state of ['active', 'restarted', 'revoked', 'unavailable'] as const) {
  void test(`external outbox recovery preserves authorization and execution fences: ${state}`, async (t) => {
    const f = await fixture(t, true),
      prepared = await f.prepare();
    assert.equal(prepared.resultReservation?.version, 2);
    const ref = await f.persist(prepared.resultReservation!.id);
    const [row] = await f.store.query<{ payload: string }>(
      'SELECT payload FROM result_outbox WHERE id=$1',
      [ref.resultId],
    );
    assert.doesNotMatch(row.payload, /base64|new durable file|output artifact/);
    await f.store.query(
      "UPDATE result_outbox SET ready_at=clock_timestamp()-interval '61 seconds' WHERE id=$1",
      [ref.resultId],
    );
    if (state === 'restarted') await f.restart();
    if (state === 'revoked') {
      f.revoke();
      await assert.rejects(f.lab.skillResult(f.task.id, ref), /revoked/);
      assert.equal((await f.store.artifacts()).length, 0);
      assert.equal((await loadResult(f.store, ref.resultId))?.deliveredAt, null);
      return;
    }
    if (state === 'unavailable') {
      f.objectBytes.clear();
      await f.lab.reconcileSkillResults();
      assert.equal((await f.store.artifacts()).length, 0);
      assert.equal(
        (await loadResult(f.store, ref.resultId, { includeFiles: false }))?.deliveredAt,
        null,
      );
      assert.equal(
        (
          await f.lab.readCommandOutput(await f.store.task(f.task.id), {
            taskId: f.task.id,
            resultId: ref.resultId,
            stream: 'stdout',
            offset: 0,
            limit: 1000,
          })
        ).text,
        'confirmed output',
      );
      await f.lab.finishRun(f.task.id, {
        ...f.identity,
        error: true,
        text: 'Delivery failed',
        resultFailure: {
          state: 'saved',
          callId: f.call.callId,
          resultId: ref.resultId,
          digest: ref.digest,
        },
      });
      assert.match(
        (await f.store.task(f.task.id)).result ?? '',
        /saved.*delivery.*View saved result/,
      );
      return;
    }
    await f.lab.reconcileSkillResults();
    await f.lab.reconcileSkillResults();
    assert.ok((await loadResult(f.store, ref.resultId))?.deliveredAt);
    assert.equal((await f.store.artifacts()).length, state === 'active' ? 1 : 0);
    assert.equal((await f.lab.files.list(f.bot.id)).files.length, state === 'active' ? 1 : 0);
    if (state === 'active') assert.equal((await f.lab.skillResult(f.task.id, ref)).applied, true);
    assert.deepEqual(f.terminated, []);
  });
}
