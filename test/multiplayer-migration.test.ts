import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { migrateTenancy } from '../src/tenancy/schema.ts';
import { TenancyStore } from '../src/tenancy/store.ts';
import { assignCompanyMembership, revokeCompanyMembership } from '../src/tenancy/companies.ts';
import { MULTIPLAYER_TABLES } from '../src/multiplayer/schema.ts';

// The fixture is pg_dump --schema-only from main 69c5580, not a current
// schema with an older version label. Never regenerate it from current code.
test('populated genuine v16 upgrades to v17 without changing personal data or tenant isolation', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url, 'Run through npm test');
  const suffix = randomBytes(8).toString('hex');
  const schema = `upgrade_${suffix}`,
    role = `upgrade_runtime_${suffix}`;
  const password = randomBytes(24).toString('hex');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  let tenancy: TenancyStore | undefined;
  t.after(async () => {
    await tenancy?.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  });
  await admin.query(
    `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`,
  );
  const fixture = await readFile(new URL('./fixtures/tenant-v16.sql', import.meta.url), 'utf8');
  await admin.query(
    fixture.replaceAll('__TENANT_SCHEMA__', schema).replaceAll('__RUNTIME_ROLE__', role),
  );
  await admin.query(`INSERT INTO ${schema}.tenant_schema VALUES (1,16,$1)`, [role]);
  await admin.query(`INSERT INTO ${schema}.runtime_ownership(id) VALUES (true)`);
  for (const table of MULTIPLAYER_TABLES) {
    assert.equal(
      (
        await admin.query<{ relation: string | null }>('SELECT to_regclass($1) AS relation', [
          `${schema}.${table}`,
        ])
      ).rows[0].relation,
      null,
    );
  }
  await admin.query(`SET search_path=${schema},pg_catalog`);
  const a = {
    userId: `usr_${randomUUID()}`,
    workspaceId: `ws_${randomUUID()}`,
    authorizationVersion: 1,
  };
  const b = {
    userId: `usr_${randomUUID()}`,
    workspaceId: `ws_${randomUUID()}`,
    authorizationVersion: 1,
  };
  for (const [scope, issuer] of [
    [a, 'https://proxy-issuer.example'],
    [b, 'https://generic.example'],
  ] as const) {
    await admin.query('INSERT INTO tenant_users(id,display_name) VALUES ($1,$1)', [scope.userId]);
    await admin.query('INSERT INTO tenant_identities(issuer,subject,user_id) VALUES ($1,$2,$2)', [
      issuer,
      scope.userId,
    ]);
    await admin.query('INSERT INTO tenant_workspaces(id,owner_user_id) VALUES ($1,$2)', [
      scope.workspaceId,
      scope.userId,
    ]);
    await admin.query('INSERT INTO tenant_memberships(user_id,workspace_id) VALUES ($1,$2)', [
      scope.userId,
      scope.workspaceId,
    ]);
    const botId = `bot-${scope.userId.replaceAll('_', '-')}`;
    const bot = {
      id: botId,
      name: scope.userId,
      instructions: 'PRIVATE_INSTRUCTIONS',
      profileVersion: 1,
      toolPolicyVersion: 1,
      toolPolicyRevision: 1,
      enabledTools: ['files'],
      paused: false,
    };
    await admin.query('INSERT INTO bots(id,workspace_id,json) VALUES ($1,$2,$3)', [
      botId,
      scope.workspaceId,
      bot,
    ]);
    await admin.query('INSERT INTO chats(id,bot_id,workspace_id,json) VALUES ($1,$2,$3,$4)', [
      `chat-${botId}`,
      botId,
      scope.workspaceId,
      { id: `chat-${botId}`, kind: 'user', content: 'PRIVATE_CHAT', time: 1 },
    ]);
    await admin.query(
      'INSERT INTO artifacts(id,workspace_id,created_at,json,content) VALUES ($1,$2,1,$3,$4)',
      [
        `file-${botId}`,
        scope.workspaceId,
        {
          id: `file-${botId}`,
          name: 'private.txt',
          botId,
          mime: 'text/plain',
          size: 12,
          createdAt: 1,
        },
        Buffer.from('PRIVATE_FILE'),
      ],
    );
    await admin.query('INSERT INTO bot_notes(id,bot_id,workspace_id,json) VALUES ($1,$2,$3,$4)', [
      `note-${botId}`,
      botId,
      scope.workspaceId,
      {
        id: `note-${botId}`,
        botId,
        title: 'Private',
        content: 'PRIVATE_NOTE',
        version: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    await admin.query('INSERT INTO migrations(id,workspace_id,json) VALUES ($1,$2,$3)', [
      'initial-bots-v1',
      scope.workspaceId,
      { initialized: true },
    ]);
  }
  const tables = [
    'tenant_users',
    'tenant_identities',
    'tenant_workspaces',
    'tenant_memberships',
    'bots',
    'chats',
    'artifacts',
    'bot_notes',
    'migrations',
  ];
  const snapshot = async () => {
    const values: Record<string, unknown[]> = {};
    for (const table of tables)
      values[table] = (
        await admin.query<{ value: unknown }>(
          `SELECT row_to_json(t) AS value FROM ${schema}.${table} t ORDER BY row_to_json(t)::text`,
        )
      ).rows.map((row) => row.value);
    return values;
  };
  const before = await snapshot();
  const runtime = new URL(url);
  runtime.username = role;
  runtime.password = password;
  await assert.rejects(TenancyStore.open(runtime.toString(), { schema }), /explicit migration/);
  await migrateTenancy(url, { schema, runtimeRole: role });
  assert.deepEqual(await snapshot(), before);
  tenancy = await TenancyStore.open(runtime.toString(), { schema });
  assert.equal(await tenancy.companyIdentity(a), null);
  await assignCompanyMembership(url,{schema,...a,companyId:'team',companyName:'Team'});
  assert.equal((await tenancy.companyIdentity(a))?.company.id, 'team');
  assert.equal(await tenancy.companyIdentity(b), null);
  assert.deepEqual(
    await tenancy.resolveIdentity({ issuer: 'https://proxy-issuer.example', subject: a.userId }),
    a,
  );
  const B = tenancy.scopedStore(b.workspaceId);
  for (const table of ['bots', 'chats', 'artifacts', 'bot_notes']) {
    assert.deepEqual(
      await B.query(`SELECT workspace_id FROM ${table} WHERE workspace_id=$1`, [a.workspaceId]),
      [],
    );
    assert.deepEqual(
      await B.query(`DELETE FROM ${table} WHERE workspace_id=$1 RETURNING workspace_id`, [
        a.workspaceId,
      ]),
      [],
    );
  }
  await assert.rejects(
    B.query('UPDATE tenant_company_memberships SET active=true'),
    /Workspace data operation failed/,
  );
  const security = (
    await admin.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[])`,
      [schema, MULTIPLAYER_TABLES],
    )
  ).rows;
  assert.equal(security.length, MULTIPLAYER_TABLES.length);
  assert.ok(security.every((row) => row.relrowsecurity && row.relforcerowsecurity));
  await tenancy.close();
  tenancy = undefined;
  await revokeCompanyMembership(url, { schema, ...a });
  await migrateTenancy(url, { schema, runtimeRole: role });
  tenancy = await TenancyStore.open(runtime.toString(), { schema });
  assert.equal(await tenancy.companyIdentity(a), null);
  assert.deepEqual(
    await snapshot(),
    before,
    'migration replay and cold store reopen preserve data',
  );
});
