import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrateTenancy } from '../src/tenancy/schema.ts';
import { provisionIdentity, revokeMembership } from '../src/tenancy/admin.ts';
import { TenancyStore } from '../src/tenancy/store.ts';
import { Lab } from '../src/lab.ts';

test('chat settings and skill lookups remain workspace-scoped and reject revoked membership', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const suffix = randomBytes(8).toString('hex'),
    schema = `test_settings_${suffix}`,
    role = `settings_runtime_${suffix}`;
  const password = randomBytes(32).toString('hex');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(
    `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`,
  );
  let tenancy: TenancyStore | undefined, lab: Lab | undefined;
  t.after(async () => {
    await lab?.close();
    await tenancy?.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`DROP ROLE ${role}`);
    await admin.end();
  });
  await migrateTenancy(url, { schema, runtimeRole: role });
  const a = await provisionIdentity(url, {
    schema,
    issuer: 'https://identity.example',
    subject: 'alice',
    displayName: 'Alice',
  });
  const b = await provisionIdentity(url, {
    schema,
    issuer: 'https://identity.example',
    subject: 'bob',
    displayName: 'Bob',
  });
  const runtime = new URL(url);
  runtime.username = role;
  runtime.password = password;
  tenancy = await TenancyStore.open(runtime.toString(), { schema });
  const A = tenancy.scopedStore(a.workspaceId),
    B = tenancy.scopedStore(b.workspaceId);
  const actor = await A.createBot({ name: 'Actor', enabledTools: ['web_search', 'computer'] }, 'actor');
  const target = await A.createBot({ name: 'Teammate' }, 'target');
  const foreign = await B.createBot(
    { name: 'Private', instructions: 'Private instructions' },
    'foreign',
  );
  lab = await Lab.open(
    A,
    {
      tenantScope: a,
      publicUrl: 'https://example.test',
      port: 0,
      seconds: 600,
      bridgeSecret: 'b'.repeat(40),
      agentConfigured: true,
    },
    {
      dispatch: async () => 'run',
      terminate: async () => {},
      assertMembership: () => A.assertMembership(a),
    },
  );
  const task = await lab.submit(actor.id, 'Configure my teammate');
  await lab.pump(actor.id);
  const pending = await A.task(task.id);
  const identity = { attemptId: pending.attemptId, executionId: 'worker' };
  await lab.claimRun(task.id, identity);
  const call = (name: string, args: Record<string, unknown>, callId: string) => ({
    ...identity,
    name,
    args,
    callId,
    epoch: 0,
  });
  await lab.taskTool(
    task.id,
    call(
      'update_bot',
      {
        botId: target.id,
        enableTools: ['web_search'],
        instructions: 'Cite sources',
        expectedInstructions: '',
      },
      'own',
    ),
  );
  assert.equal((await A.bot(target.id)).instructions, 'Cite sources');
  for (const name of ['get_bot', 'list_skills', 'read_skill', 'update_bot'])
    await assert.rejects(
      lab.taskTool(
        task.id,
        call(
          name,
          {
            botId: foreign.id,
            ...(name === 'update_bot'
              ? { enableTools: ['computer'] }
              : name === 'read_skill'
                ? { name: 'render-web-services' }
                : {}),
          },
          name,
        ),
      ),
      /not found/,
    );
  assert.deepEqual((await B.bot(foreign.id)).enabledTools, []);
  assert.equal((await B.bot(foreign.id)).instructions, 'Private instructions');
  await revokeMembership(url, { schema, ...a });
  await assert.rejects(
    lab.taskTool(
      task.id,
      call('update_bot', { botId: target.id, enableTools: ['computer'] }, 'revoked'),
    ),
    /revoked|authorization|membership|access denied/i,
  );
});
