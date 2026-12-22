import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { migrateTenancy } from '../src/tenancy/schema.ts';
import { PEOPLE_CONVERSATION_TABLES } from '../src/storage/people-conversations.ts';

// The fixture is pg_dump --schema-only from main c87e9f3. Never regenerate it from current code.
test('genuine v18 upgrades to the current schema with forced row security on people conversations', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url, 'Run through npm test');
  const suffix = randomBytes(8).toString('hex');
  const schema = `upgrade19_${suffix}`,
    role = `upgrade19_runtime_${suffix}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  t.after(async () => {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  });
  await admin.query(
    `CREATE ROLE ${role} LOGIN PASSWORD '${randomBytes(24).toString('hex')}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`,
  );
  const fixture = await readFile(new URL('./fixtures/tenant-v18.sql', import.meta.url), 'utf8');
  await admin.query(
    fixture.replaceAll('__TENANT_SCHEMA__', schema).replaceAll('__RUNTIME_ROLE__', role),
  );
  await admin.query(`INSERT INTO ${schema}.tenant_schema VALUES (1,18,$1)`, [role]);
  await admin.query(`INSERT INTO ${schema}.runtime_ownership(id) VALUES (true)`);
  for (const table of PEOPLE_CONVERSATION_TABLES)
    assert.equal(
      (await admin.query('SELECT to_regclass($1) AS relation', [`${schema}.${table}`])).rows[0]
        .relation,
      null,
    );
  await migrateTenancy(url, { schema, runtimeRole: role });
  await migrateTenancy(url, { schema, runtimeRole: role });
  assert.equal(
    (await admin.query(`SELECT version FROM ${schema}.tenant_schema`)).rows[0].version,
    20,
  );
  for (const table of PEOPLE_CONVERSATION_TABLES) {
    const security = await admin.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2`,
      [schema, table],
    );
    assert.deepEqual(security.rows[0], { relrowsecurity: true, relforcerowsecurity: true });
    const policies = await admin.query<{ policyname: string; cmd: string }>(
      'SELECT policyname,cmd FROM pg_policies WHERE schemaname=$1 AND tablename=$2 ORDER BY policyname',
      [schema, table],
    );
    assert.deepEqual(policies.rows, [
      { policyname: 'multiplayer_read', cmd: 'SELECT' },
      { policyname: 'workspace_isolation', cmd: 'ALL' },
    ]);
  }
});
