import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrateTenancy } from '../src/tenancy/schema.ts';
import { provisionIdentity } from '../src/tenancy/admin.ts';
import { TenancyStore } from '../src/tenancy/store.ts';
import { provisionResultWriter } from '../src/results/schema.ts';
import {
  reserveResult,
  loadResult,
  pendingResults,
  markResultDelivered,
} from '../src/results/storage.ts';
import { persistResult, probeResult } from '../src/results/writer.ts';
import type { ResultIdentity } from '../shared/contracts/result-outbox.ts';

for (const external of [false, true])
  void test(`durable results remain tenant-bound across writer capabilities, restart and delivery (objects=${external})`, async (t) => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw Error('TEST_DATABASE_URL required');
    const suffix = randomBytes(10).toString('hex');
    const schema = `test_result_security_${suffix}`;
    const runtimeRole = `result_runtime_${suffix}`,
      writerRole = `result_writer_${suffix}`;
    const password = randomBytes(24).toString('hex');
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const data = new Map<string, Buffer>();
    const objects: import('../src/storage/artifact-objects.ts').ArtifactObjects | undefined =
      external
        ? {
            location: 'test:private:tenant-results',
            async put(key, bytes) {
              data.set(key, Buffer.from(bytes));
            },
            async get(key) {
              const bytes = data.get(key);
              if (!bytes) throw new Error('Unavailable');
              return Buffer.from(bytes);
            },
            async delete(key) {
              data.delete(key);
            },
          }
        : undefined;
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
    await provisionResultWriter(admin, { schema, role: writerRole });
    tenancy = await TenancyStore.open(runtimeUrl.href, { schema, artifactObjects: objects });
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
    const identityA: ResultIdentity = { ...common, taskId: randomUUID(), authorization: alice };
    const identityB: ResultIdentity = { ...common, taskId: randomUUID(), authorization: bob };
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
    const reservationA = await reserveResult(A, identityA),
      reservationB = await reserveResult(B, identityB);
    const options = { databaseUrl: writerUrl.href, schema, wait: async () => {}, objects };
    await assert.rejects(reserveResult(A, identityB), /workspace/);
    for (const forged of [
      { ...reservationA, workspaceId: bob.workspaceId },
      { ...reservationB, token: reservationA.token },
      { ...reservationA, workspaceId: undefined },
    ]) {
      await assert.rejects(probeResult(forged, options));
      await assert.rejects(persistResult(forged, { stdout: 'forged' }, options));
    }
    const referenceA = await persistResult(
      reservationA,
      {
        stdout: 'Alice completed result',
        exitCode: 0,
        ...(external
          ? {
              files: [
                { path: 'private.txt', base64: Buffer.from('Alice secret').toString('base64') },
              ],
            }
          : {}),
      },
      options,
    );
    const referenceB = await persistResult(
      reservationB,
      {
        stdout: 'Bob completed result',
        exitCode: 0,
        ...(external
          ? {
              files: [
                { path: 'private.txt', base64: Buffer.from('Bob secret').toString('base64') },
              ],
            }
          : {}),
      },
      options,
    );
    assert.deepEqual(await pendingResults(A), [referenceA]);
    assert.deepEqual(await pendingResults(B), [referenceB]);
    assert.equal(await loadResult(A, referenceB.id), null);
    assert.equal(await loadResult(B, referenceA.id), null);
    await markResultDelivered(B, referenceA.id);
    assert.equal((await loadResult(A, referenceA.id))?.deliveredAt, null);
    await tenancy.close();
    tenancy = await TenancyStore.open(runtimeUrl.href, { schema, artifactObjects: objects });
    const restartedA = tenancy.scopedStore(alice.workspaceId),
      restartedB = tenancy.scopedStore(bob.workspaceId);
    assert.equal(
      (await loadResult(restartedA, referenceA.id))?.result.stdout,
      'Alice completed result',
    );
    assert.equal(
      (await loadResult(restartedB, referenceB.id))?.result.stdout,
      'Bob completed result',
    );
    assert.equal(await loadResult(restartedB, referenceA.id), null);
    if (external) {
      assert.equal(
        (await loadResult(restartedA, referenceA.id))?.result.files?.[0].base64,
        Buffer.from('Alice secret').toString('base64'),
      );
      assert.equal(
        (await loadResult(restartedB, referenceB.id))?.result.files?.[0].base64,
        Buffer.from('Bob secret').toString('base64'),
      );
      assert.equal(data.size, 2);
    }
    await markResultDelivered(restartedA, referenceA.id);
    assert.deepEqual(await pendingResults(restartedA), []);
    assert.deepEqual(await pendingResults(restartedB), [referenceB]);
    const [{ row_security, forced }] = (
      await admin.query<{ row_security: boolean; forced: boolean }>(
        'SELECT relrowsecurity AS row_security,relforcerowsecurity AS forced FROM pg_class WHERE oid=$1::regclass',
        [`${schema}.result_outbox`],
      )
    ).rows;
    assert.deepEqual({ row_security, forced }, { row_security: true, forced: true });
  });
