import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import { resultWriterDatabase } from '../src/results/writer-database.ts';
import { resultDatabaseConfig, ResultStorageError } from '../src/results/writer.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { provisionResultWriter } from '../src/results/schema.ts';
import {
  createRecoveryPayloadTables,
  provisionRecoveryPayloadWriter,
} from '../src/results/journal-schema.ts';
import {
  reserveRecoveryPayload,
  loadRecoveryPayload,
  markRecoveryPayloadApplied,
  pendingRecoveryPayloads,
} from '../src/results/journal-storage.ts';
import { persistRecoveryPayload, probeRecoveryPayload } from '../src/results/journal-writer.ts';
import {
  encodeRecoveryPayload,
  type RecoveryPayloadIdentity,
  type RecoveryPayloadMetadata,
} from '../shared/contracts/recovery-payload.ts';
import type { ResultReservation } from '../shared/contracts/result-outbox.ts';

function metadata(payload: unknown): RecoveryPayloadMetadata {
  const bytes = encodeRecoveryPayload(payload);
  const parsed: unknown = JSON.parse(bytes);
  assert.ok(parsed && typeof parsed === 'object' && 'phase' in parsed);
  const phase = parsed.phase;
  assert.ok(phase === 'begin' || phase === 'complete' || phase === 'checkpoint');
  return {
    digest: createHash('sha256').update(bytes).digest('hex'),
    bytes: Buffer.byteLength(bytes),
    payloadPhase: phase,
  };
}
const capability = (): ResultReservation => ({
  version: 1,
  id: randomUUID(),
  token: randomBytes(32).toString('hex'),
});
async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const suffix = randomUUID().replaceAll('-', '');
  const schema = `test_journal_${suffix}`,
    role = `journal_writer_${suffix}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  await admin.query(`SET search_path=${schema},pg_catalog`);
  await createRecoveryPayloadTables(admin);
  const password = randomBytes(24).toString('hex');
  const [command] = (
    await admin.query<{ sql: string }>(
      "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT', $1::text,$2::text) AS sql",
      [role, password],
    )
  ).rows;
  await admin.query(command.sql);
  t.after(async () => {
    await store.close();
    try {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.query(`DROP OWNED BY ${role}`);
      await admin.query(`DROP ROLE ${role}`);
    } finally {
      await admin.end();
    }
  });
  await provisionResultWriter(admin, { schema, role });
  await provisionRecoveryPayloadWriter(admin, { schema, role });
  // Provisioning remains idempotent after both pairs of narrow functions exist.
  await provisionResultWriter(admin, { schema, role });
  await provisionRecoveryPayloadWriter(admin, { schema, role });
  const writerUrl = new URL(url);
  writerUrl.username = role;
  writerUrl.password = password;
  const options = { databaseUrl: writerUrl.href, schema, wait: async () => {} };
  const identity: RecoveryPayloadIdentity = {
    taskId: randomUUID(),
    attemptId: randomUUID(),
    executionId: randomUUID(),
  };
  await store.query('INSERT INTO tasks(id,bot_id,created_at,json) VALUES($1,$2,0,$3)', [
    identity.taskId,
    'scout',
    {},
  ]);
  return { store, admin, schema, role, options, identity };
}

void test('journal reservations bind exact metadata and capability once, including concurrent lost-response retries', async (t) => {
  const { store, identity, options } = await fixture(t);
  const payload = {
    phase: 'begin',
    key: 'tool:0:0',
    deliveryId: randomUUID(),
    input: { command: 'PRIVATE_COMMAND' },
  };
  const reservation = capability(),
    expected = metadata(payload);
  assert.deepEqual(
    await Promise.all([
      reserveRecoveryPayload(store, identity, reservation, expected),
      reserveRecoveryPayload(store, identity, reservation, expected),
    ]),
    [reservation, reservation],
  );
  assert.equal(await loadRecoveryPayload(store, reservation.id), null);
  await probeRecoveryPayload(reservation, options);
  const [row] = await store.query<{ count: number; bytes: number; token: string }>(
    'SELECT count(*)::integer AS count,sum(payload_bytes)::integer AS bytes,max(token_hash) AS token FROM recovery_payloads',
  );
  assert.equal(row.count, 1);
  assert.equal(row.bytes, expected.bytes);
  assert.equal(row.token, createHash('sha256').update(reservation.token).digest('hex'));
  for (const changed of [
    { ...expected, digest: '0'.repeat(64) },
    { ...expected, bytes: expected.bytes + 1 },
    { ...expected, payloadPhase: 'complete' as const },
  ])
    await assert.rejects(reserveRecoveryPayload(store, identity, reservation, changed), /changed/);
  await assert.rejects(
    reserveRecoveryPayload(
      store,
      { ...identity, executionId: 'replacement' },
      reservation,
      expected,
    ),
    /changed/,
  );
  await assert.rejects(
    reserveRecoveryPayload(store, identity, { ...reservation, token: '0'.repeat(64) }, expected),
    /changed/,
  );
  await assert.rejects(
    persistRecoveryPayload({ ...reservation, token: '0'.repeat(64) }, payload, options),
  );
  await assert.rejects(
    persistRecoveryPayload({ ...reservation, workspaceId: 'foreign' }, payload, options),
  );
  await assert.rejects(
    persistRecoveryPayload(reservation, { ...payload, key: 'changed' }, options),
  );
  assert.deepEqual(await persistRecoveryPayload(reservation, payload, options), {
    id: reservation.id,
    digest: expected.digest,
  });
  assert.deepEqual((await loadRecoveryPayload(store, reservation.id))?.payload, payload);
});

void test('full begin, complete and checkpoint JSON persists privately above four MB without replacement', async (t) => {
  const { store, identity, options, schema } = await fixture(t);
  const privateText = 'PRIVATE_PAYLOAD_'.repeat(350_000);
  for (const payload of [
    {
      phase: 'begin',
      key: 'model:0',
      input: { messages: [{ role: 'user', content: privateText }] },
    },
    {
      phase: 'complete',
      key: 'tool:0:0',
      result: { stdout: privateText, files: [{ path: 'result.txt', base64: 'aGVsbG8=' }] },
    },
    {
      phase: 'checkpoint',
      revision: 0,
      checkpoint: {
        turn: 1,
        messages: [{ role: 'assistant', content: privateText }],
        attachmentsLoaded: true,
      },
    },
  ]) {
    const expected = metadata(payload);
    assert.ok(expected.bytes > 4_000_000);
    const reservation = await reserveRecoveryPayload(store, identity, capability(), expected);
    const [first, repeated] = await Promise.all([
      persistRecoveryPayload(reservation, payload, options),
      persistRecoveryPayload(reservation, payload, options),
    ]);
    assert.deepEqual(first, repeated);
    const loaded = await loadRecoveryPayload(store, reservation.id);
    assert.deepEqual(loaded?.payload, payload);
    assert.deepEqual(loaded?.identity, identity);
    await markRecoveryPayloadApplied(store, reservation.id);
    const applied = (await loadRecoveryPayload(store, reservation.id))?.appliedAt;
    assert.ok(applied);
    await markRecoveryPayloadApplied(store, reservation.id);
    assert.equal((await loadRecoveryPayload(store, reservation.id))?.appliedAt, applied);
    assert.deepEqual(await persistRecoveryPayload(reservation, payload, options), first);
  }
  const writer = new pg.Client({ connectionString: options.databaseUrl });
  await writer.connect();
  try {
    for (const sql of [
      `SELECT * FROM ${schema}.recovery_payloads`,
      `SELECT * FROM ${schema}.tasks`,
      `DELETE FROM ${schema}.recovery_payloads`,
    ])
      await assert.rejects(writer.query(sql), /permission denied/);
  } finally {
    await writer.end();
  }
  await store.query('DELETE FROM tasks WHERE id=$1', [identity.taskId]);
  const [remaining] = await store.query<{ count: number }>(
    'SELECT count(*)::integer AS count FROM recovery_payloads',
  );
  assert.equal(remaining.count, 0);
});

void test('journal reservation budgets bound both bytes and rows and exact retries consume no quota', async (t) => {
  const { store, identity } = await fixture(t);
  const expected: RecoveryPayloadMetadata = {
    digest: 'a'.repeat(64),
    bytes: 16_000_000,
    payloadPhase: 'begin',
  };
  const first = capability();
  await reserveRecoveryPayload(store, identity, first, expected);
  for (let index = 1; index < 16; index++)
    await reserveRecoveryPayload(store, identity, capability(), expected);
  await assert.rejects(
    reserveRecoveryPayload(store, identity, capability(), { ...expected, bytes: 1 }),
    /task storage limit/,
  );
  assert.deepEqual(await reserveRecoveryPayload(store, identity, first, expected), first);
  await store.query('DELETE FROM recovery_payloads WHERE task_id=$1', [identity.taskId]);
  await store.query(
    `INSERT INTO recovery_payloads(id,task_id,identity,token_hash,digest,payload_bytes,payload_phase)
    SELECT gen_random_uuid(),$1,$2,repeat('a',64),repeat('b',64),1,'begin' FROM generate_series(1,2048)`,
    [identity.taskId, identity],
  );
  await assert.rejects(
    reserveRecoveryPayload(store, identity, capability(), { ...expected, bytes: 1 }),
    /task storage limit/,
  );
});

void test('canonical journal encoding rejects unsupported data and size, and SQL verifies the bound phase', async (t) => {
  const timestamp = new Date('2026-11-12T10:00:00.000Z');
  assert.equal(
    encodeRecoveryPayload({ phase: 'complete', result: { createdAt: timestamp } }),
    encodeRecoveryPayload({ phase: 'complete', result: { createdAt: timestamp.toISOString() } }),
  );
  assert.equal(
    encodeRecoveryPayload({ phase: 'complete', result: { b: 2, a: 1 } }),
    encodeRecoveryPayload({ result: { a: 1, b: 2 }, phase: 'complete' }),
  );
  for (const value of [
    null,
    { phase: 'load' },
    { phase: 'begin', input: Infinity },
    { phase: 'complete', result: 1n },
    { phase: 'complete', result: new Date(NaN) },
    { phase: 'complete', result: { toJSON: () => 'not a supported value' } },
    { phase: 'complete', result: 'x'.repeat(16_000_000) },
  ])
    assert.throws(() => encodeRecoveryPayload(value), /recovery|Recovery/);
  const cycle: Record<string, unknown> = { phase: 'begin' };
  cycle.input = cycle;
  assert.throws(() => encodeRecoveryPayload(cycle), /Invalid recovery JSON/);
  const { store, identity, options } = await fixture(t);
  const payload = { phase: 'begin', input: {} };
  const reservation = await reserveRecoveryPayload(store, identity, capability(), {
    ...metadata(payload),
    payloadPhase: 'complete',
  });
  await assert.rejects(persistRecoveryPayload(reservation, payload, options));
  assert.equal(await loadRecoveryPayload(store, reservation.id), null);
});

void test('recovery payload scans include confirmations only and advance fairly without marking failed rows', async (t) => {
  const { store, identity, options } = await fixture(t);
  const references: { id: string; digest: string }[] = [];
  for (const phase of ['begin', 'complete', 'checkpoint'] as const) {
    const payload = { phase, key: 'tool:0:0', result: { text: 'confirmed' } };
    const reservation = await reserveRecoveryPayload(
      store,
      identity,
      capability(),
      metadata(payload),
    );
    const reference = await persistRecoveryPayload(reservation, payload, options);
    if (phase !== 'begin') references.push(reference);
  }
  references.sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(await pendingRecoveryPayloads(store, 1), references.slice(0, 1));
  assert.deepEqual(await pendingRecoveryPayloads(store, 1, references[0].id), references.slice(1));
  assert.deepEqual(await pendingRecoveryPayloads(store, 1, references[1].id), []);
  await assert.rejects(
    store.transaction(async () => {
      await markRecoveryPayloadApplied(store, references[0].id);
      throw new Error('roll back apply');
    }),
    /roll back apply/,
  );
  assert.deepEqual(await pendingRecoveryPayloads(store), references);
  await markRecoveryPayloadApplied(store, references[0].id);
  assert.deepEqual(await pendingRecoveryPayloads(store), references.slice(1));
  await assert.rejects(pendingRecoveryPayloads(store, 101), /scan limit/);
});

void test('journal writes reuse the restricted socket while every capability is checked again', async (t) => {
  const { store, admin, options, identity } = await fixture(t);
  const payload = { phase: 'complete', key: 'model:0', result: { content: 'private result' } };
  const reservation = await reserveRecoveryPayload(
    store,
    identity,
    capability(),
    metadata(payload),
  );
  const pool = resultWriterDatabase(resultDatabaseConfig(options.databaseUrl));
  assert.ok(pool);
  const backend = async () =>
    (await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  try {
    await probeRecoveryPayload(reservation, options);
    const first = await backend();
    const reference = await persistRecoveryPayload(reservation, payload, options);
    assert.equal(await backend(), first);
    assert.deepEqual(await persistRecoveryPayload(reservation, payload, options), reference);
    assert.equal(await backend(), first);
    assert.equal(pool.totalCount, 1);
    assert.equal(pool.idleCount, 1);

    // A prior successful reservation does not authorize a different token on
    // this same transport. SQL failure discards the socket before further work.
    await assert.rejects(
      probeRecoveryPayload({ ...reservation, token: '0'.repeat(64) }, options),
      ResultStorageError,
    );
    await probeRecoveryPayload(reservation, options);
    const replacement = await backend();
    assert.notEqual(replacement, first);
    assert.deepEqual(await persistRecoveryPayload(reservation, payload, options), reference);

    // An idle connection can disappear between tasks. Its error is contained
    // and the next immutable delivery opens a fresh verified connection.
    await admin.query('SELECT pg_terminate_backend($1)', [replacement]);
    for (let i = 0; pool.totalCount && i < 100; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(pool.totalCount, 0);
    assert.deepEqual(await persistRecoveryPayload(reservation, payload, options), reference);
    assert.notEqual(await backend(), replacement);
    assert.deepEqual((await loadRecoveryPayload(store, reservation.id))?.payload, payload);
  } finally {
    await pool.end();
  }
});

void test('concurrent journal deliveries use at most two sockets and preserve one immutable receipt', async (t) => {
  const { store, admin, schema, options, identity } = await fixture(t);
  const payload = {
    phase: 'complete',
    key: 'model:0',
    result: { content: 'bounded parallel writes' },
  };
  const reservation = await reserveRecoveryPayload(
    store,
    identity,
    capability(),
    metadata(payload),
  );
  const pool = resultWriterDatabase(resultDatabaseConfig(options.databaseUrl));
  assert.ok(pool);
  await admin.query('BEGIN');
  await admin.query(`SELECT id FROM ${schema}.recovery_payloads WHERE id=$1 FOR UPDATE`, [
    reservation.id,
  ]);
  const results = Promise.all(
    Array.from({ length: 12 }, () => persistRecoveryPayload(reservation, payload, options)),
  );
  void results.catch(() => {});
  try {
    for (let i = 0; (pool.totalCount !== 2 || pool.waitingCount !== 10) && i < 100; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(pool.totalCount, 2);
    assert.equal(pool.waitingCount, 10);
    await admin.query('COMMIT');
    const receipts = await results;
    assert.equal(new Set(receipts.map((receipt) => JSON.stringify(receipt))).size, 1);
    assert.equal(pool.totalCount, 2);
    assert.equal(pool.idleCount, 2);
    assert.deepEqual((await loadRecoveryPayload(store, reservation.id))?.payload, payload);
  } finally {
    await admin.query('ROLLBACK');
    await results.catch(() => {});
    await pool.end();
  }
});
