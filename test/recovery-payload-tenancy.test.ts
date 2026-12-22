import { resultWriterDatabase } from '../src/results/writer-database.ts';
import { resultDatabaseConfig } from '../src/results/writer.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrateTenancy } from '../src/tenancy/schema.ts';
import { provisionIdentity } from '../src/tenancy/admin.ts';
import { TenancyStore } from '../src/tenancy/store.ts';
import { provisionRecoveryPayloadWriter } from '../src/results/journal-schema.ts';
import {
  reserveRecoveryPayload,
  loadRecoveryPayload,
  pendingRecoveryPayloads,
  markRecoveryPayloadApplied,
} from '../src/results/journal-storage.ts';
import { persistRecoveryPayload, probeRecoveryPayload } from '../src/results/journal-writer.ts';
import {
  encodeRecoveryPayload,
  type RecoveryPayloadIdentity,
} from '../shared/contracts/recovery-payload.ts';
const payloadA = {
  phase: 'complete' as const,
  key: 'model:0',
  result: { text: 'Alice completed result' },
};
const payloadB = {
  phase: 'complete' as const,
  key: 'model:0',
  result: { text: 'Bob completed result' },
};
const metadata = (payload: typeof payloadA) => {
  const encoded = encodeRecoveryPayload(payload);
  return {
    digest: createHash('sha256').update(encoded).digest('hex'),
    bytes: Buffer.byteLength(encoded),
    payloadPhase: payload.phase,
  };
};
const capability = () => ({
  version: 1 as const,
  id: randomUUID(),
  token: randomBytes(32).toString('hex'),
});

void test('private recovery payloads remain tenant-bound across capabilities, restart and applied markers', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw Error('TEST_DATABASE_URL required');
  const suffix = randomBytes(10).toString('hex');
  const schema = `test_result_security_${suffix}`;
  const runtimeRole = `result_runtime_${suffix}`,
    writerRole = `result_writer_${suffix}`;
  const password = randomBytes(24).toString('hex');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  let tenancy: TenancyStore | undefined;
  t.after(async () => {
    await tenancy?.close();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      for (const role of [writerRole, runtimeRole]) {
        await admin.query(`DROP OWNED BY ${role}`);
        await admin.query(`DROP ROLE ${role}`);
      }
    } finally {
      await admin.end();
    }
  });
  for (const role of [runtimeRole, writerRole]) {
    const [command] = (
      await admin.query<{ sql: string }>(
        "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT', $1::text, $2::text) AS sql",
        [role, password],
      )
    ).rows;
    await admin.query(command.sql);
  }
  await migrateTenancy(url, { schema, runtimeRole });
  const alice = await provisionIdentity(url, {
    schema,
    issuer: 'https://identity.example',
    subject: 'alice',
  });
  const bob = await provisionIdentity(url, {
    schema,
    issuer: 'https://identity.example',
    subject: 'bob',
  });
  const runtimeUrl = new URL(url);
  runtimeUrl.username = runtimeRole;
  runtimeUrl.password = password;
  const writerUrl = new URL(url);
  writerUrl.username = writerRole;
  writerUrl.password = password;
  await provisionRecoveryPayloadWriter(admin, { schema, role: writerRole });
  tenancy = await TenancyStore.open(runtimeUrl.href, { schema });
  const A = tenancy.scopedStore(alice.workspaceId),
    B = tenancy.scopedStore(bob.workspaceId);
  const botA = await A.createBot({ name: 'Alice' }, randomUUID());
  const botB = await B.createBot({ name: 'Bob' }, randomUUID());
  const common = {
    callId: 'command',
    attemptId: randomUUID(),
    executionId: randomUUID(),
    sessionId: randomUUID(),
    desktopEpoch: 3,
  };
  const identityA: RecoveryPayloadIdentity = {
    ...common,
    taskId: randomUUID(),
    authorization: alice,
  };
  const identityB: RecoveryPayloadIdentity = {
    ...common,
    taskId: randomUUID(),
    authorization: bob,
  };
  await A.query('INSERT INTO tasks(id,bot_id,created_at,json) VALUES($1,$2,0,$3)', [
    identityA.taskId,
    botA.id,
    { id: identityA.taskId, botId: botA.id, authorization: alice },
  ]);
  await B.query('INSERT INTO tasks(id,bot_id,created_at,json) VALUES($1,$2,0,$3)', [
    identityB.taskId,
    botB.id,
    { id: identityB.taskId, botId: botB.id, authorization: bob },
  ]);
  const reservationA = await reserveRecoveryPayload(A, identityA, capability(), metadata(payloadA)),
    reservationB = await reserveRecoveryPayload(B, identityB, capability(), metadata(payloadB));
  const options = { databaseUrl: writerUrl.href, schema, wait: async () => {} };
  await assert.rejects(
    reserveRecoveryPayload(A, identityB, capability(), metadata(payloadB)),
    /workspace/,
  );
  for (const forged of [
    { ...reservationA, workspaceId: bob.workspaceId },
    { ...reservationB, token: reservationA.token },
    { ...reservationA, workspaceId: undefined },
  ]) {
    await assert.rejects(probeRecoveryPayload(forged, options));
    await assert.rejects(
      persistRecoveryPayload(forged, { phase: 'complete', result: 'forged' }, options),
    );
  }
  const referenceA = await persistRecoveryPayload(reservationA, payloadA, options);
  const pool = resultWriterDatabase(resultDatabaseConfig(options.databaseUrl));
  assert.ok(pool);
  t.after(() => pool.end());
  const session = async () =>
    (
      await pool.query<{ pid: number; workspace: string | null }>(
        "SELECT pg_backend_pid() AS pid,current_setting('app.workspace_id',true) AS workspace",
      )
    ).rows[0];
  const afterAlice = await session();
  const referenceB = await persistRecoveryPayload(reservationB, payloadB, options);
  const afterBob = await session();
  assert.equal(afterBob.pid, afterAlice.pid);
  assert.ok(afterAlice.workspace === null || afterAlice.workspace === '');
  assert.ok(afterBob.workspace === null || afterBob.workspace === '');
  // Even after two successful tenants on the same socket, a mismatched scope
  // cannot inherit the preceding query's transaction-local authorization.
  await assert.rejects(
    probeRecoveryPayload({ ...reservationA, workspaceId: bob.workspaceId }, options),
  );
  assert.deepEqual(await persistRecoveryPayload(reservationA, payloadA, options), referenceA);
  assert.deepEqual(await pendingRecoveryPayloads(A), [referenceA]);
  assert.deepEqual(await pendingRecoveryPayloads(B), [referenceB]);
  assert.equal(await loadRecoveryPayload(A, referenceB.id), null);
  assert.equal(await loadRecoveryPayload(B, referenceA.id), null);
  await markRecoveryPayloadApplied(B, referenceA.id);
  assert.equal((await loadRecoveryPayload(A, referenceA.id))?.appliedAt, null);
  await tenancy.close();
  tenancy = await TenancyStore.open(runtimeUrl.href, { schema });
  const restartedA = tenancy.scopedStore(alice.workspaceId),
    restartedB = tenancy.scopedStore(bob.workspaceId);
  assert.deepEqual((await loadRecoveryPayload(restartedA, referenceA.id))?.payload, payloadA);
  assert.deepEqual((await loadRecoveryPayload(restartedB, referenceB.id))?.payload, payloadB);
  assert.equal(await loadRecoveryPayload(restartedB, referenceA.id), null);
  await markRecoveryPayloadApplied(restartedA, referenceA.id);
  assert.deepEqual(await pendingRecoveryPayloads(restartedA), []);
  assert.deepEqual(await pendingRecoveryPayloads(restartedB), [referenceB]);
  const [{ row_security, forced }] = (
    await admin.query<{ row_security: boolean; forced: boolean }>(
      'SELECT relrowsecurity AS row_security,relforcerowsecurity AS forced FROM pg_class WHERE oid=$1::regclass',
      [`${schema}.recovery_payloads`],
    )
  ).rows;
  assert.deepEqual({ row_security, forced }, { row_security: true, forced: true });
});
