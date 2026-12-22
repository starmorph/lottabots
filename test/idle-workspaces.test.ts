import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { testTenancy } from './helpers/model-database.ts';
import { createApp } from '../src/server.ts';
import { observeWorkspace } from '../src/tenancy/activity.ts';
import { tenantMaintenance } from '../src/tenancy/maintenance.ts';
import { revokeMembership } from '../src/tenancy/admin.ts';
import { setTimeout as wait } from 'node:timers/promises';
import { pendingWorkspaceWork } from '../src/runtime/workspace-jobs.ts';
import { sessionNeedsMaintenance } from '../src/runtime/maintenance.ts';
import { MultiplayerService } from '../src/multiplayer/service.ts';
import { SlackService } from '../src/slack/service.ts';

test('empty tenants sleep across scheduler, Slack and collaboration checks, then wake independently', async (t) => {
  const { tenancy, A, B, a } = await testTenancy(t);
  const multiplayer = new MultiplayerService(tenancy, async () => {
    throw new Error('unexpected execution');
  });
  const slack = new SlackService(
    tenancy,
    multiplayer,
    {
      appId: 'A123',
      teamId: 'T123',
      signingSecret: 'fixture',
      botUserId: 'U123',
      botToken: 'fixture',
    },
    () => true,
    {
      verify: async () => {},
      photo: async () => null,
      send: async () => {
        throw new Error('unexpected send');
      },
    },
  );
  const [bot] = await A.bots();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const maintenance = tenantMaintenance(
    tenancy,
    new Map(),
    slack,
    multiplayer,
    async () => {},
    () => true,
  );
  t.after(maintenance.close);
  const awake = new Set<string>();
  t.after(
    observeWorkspace(A, () => {
      awake.add('A');
    }),
  );
  t.after(
    observeWorkspace(B, () => {
      awake.add('B');
    }),
  );
  const tick = async () => {
    await maintenance.discover();
    await maintenance.slack();
    await maintenance.collaboration();
  };
  await tick();
  const query = t.mock.method(tenancy, 'query');
  const inventory = t.mock.method(tenancy, 'listActiveWorkspaces');
  for (let second = 1; second <= 60; second++) {
    now = second * 1000;
    await tick();
  }
  assert.equal(query.mock.callCount(), 0, 'no per-workspace poll for dormant tenants');
  assert.equal(inventory.mock.callCount(), 0, 'no repeat inventory');
  await A.bots();
  assert.equal(awake.size, 0);
  await A.transaction(async () => {
    await A.createTask(bot.id, 'test', { requestId: 'wakeup', authorization: a });
    assert.equal(awake.size, 0, 'only wake after transaction finishes');
  });
  assert.deepEqual([...awake], ['A']);
  query.mock.resetCalls();
  await tick();
  assert.ok((await pendingWorkspaceWork(A)).scheduler);
  assert.ok(query.mock.calls.every((call) => call.arguments[0] === a.workspaceId));
  assert.ok(inventory.mock.calls.every((call) => call.arguments[0]?.length === 1));
});

test('membership changes wake the coordinator and are checked against the database', async (t) => {
  const { tenancy, a, adminUrl, schema } = await testTenancy(t);
  const changed = Promise.withResolvers<void>();
  t.after(
    tenancy.observeActivity((id) => {
      if (id === null) changed.resolve();
    }),
  );
  await revokeMembership(adminUrl, { schema, ...a });
  await Promise.race([
    changed.promise,
    wait(2500, undefined, { ref: false }).then(() => {
      throw new Error('missing membership notification');
    }),
  ]);
  assert.deepEqual(await tenancy.listActiveWorkspaces([a.workspaceId]), []);
});

test('a durable reminder supplies a deadline even when no bot is running', async (t) => {
  const { A } = await testTenancy(t);
  const [bot] = await A.bots();
  const due = Date.now() + 3600000;
  await A.query(
    "INSERT INTO reminders(id,bot_id,json,due_at,status) VALUES('timer',$1,$2,$3,'pending')",
    [bot.id, { id: 'timer', botId: bot.id, status: 'pending' }, new Date(due)],
  );
  const deadlines: number[] = [];
  assert.equal((await pendingWorkspaceWork(A, (time) => deadlines.push(time))).reminders, false);
  assert.deepEqual(deadlines, [due]);
  await A.query("UPDATE reminders SET due_at=now()-interval '1 second'");
  assert.equal((await pendingWorkspaceWork(A)).reminders, true);
});

test('a cold coordinator restores deadlines, then wakes on a task commit and dispatches once', async (t) => {
  const { tenancy, A, a } = await testTenancy(t);
  const [bot] = await A.bots();
  const due = Date.now() + 1200;
  const reminder = {
    id: 'cold',
    botId: bot.id,
    version: 1,
    status: 'pending',
    message: 'A reminder',
    dueAt: new Date(due).toISOString(),
    authorization: a,
    timeZone: 'UTC',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await A.query(
    "INSERT INTO reminders(id,bot_id,json,due_at,status) VALUES('cold',$1,$2,$3,'pending')",
    [bot.id, reminder, reminder.dueAt],
  );
  const calls: unknown[][] = [];
  const app = await createApp(
    {
      managedReadiness: true,
      tenantScope: a,
      publicUrl: 'https://example.test',
      port: 0,
      seconds: 600,
      agentConfigured: true,
      bridgeSecret: 'b'.repeat(40),
    },
    {
      assertMembership: () => tenancy.assertMembership(a),
      terminate: async () => {},
      dispatch: async (...args) => {
        calls.push(args);
        return 'trn-test';
      },
    },
    A,
  );
  try {
    app.activate();
    const messages = () => A.query("SELECT id FROM chats WHERE json->>'reminderId'='cold'");
    for (let i = 0; i < 100 && !(await messages()).length; i++) await wait(50);
    assert.equal((await messages()).length, 1);
    assert.ok(Date.now() >= due);
    await wait(1500);
    const task = await A.createTask(bot.id, 'wake up', {
      requestId: 'test-wake',
      authorization: a,
    });
    for (let i = 0; i < 80 && !calls.length; i++) await wait(50);
    await wait(1200);
    assert.deepEqual(
      calls.map((call) => call.slice(0, 2)),
      [['run-bot', task.id]],
    );
    assert.equal((await messages()).length, 1);
  } finally {
    await app.close();
  }
});

test('a reserved result stays observable on the next tick even if a different connection delivers it', async (t) => {
  const { A, a, admin, schema } = await testTenancy(t);
  const [bot] = await A.bots();
  const task = await A.createTask(bot.id, 'test', { requestId: 'receipt', authorization: a });
  await A.saveTask({ ...task, status: 'interrupted' });
  const id = randomUUID();
  await A.query("INSERT INTO result_outbox(id,task_id,identity,token_hash) VALUES($1,$2,'{}',$3)", [
    id,
    task.id,
    'a'.repeat(64),
  ]);
  assert.equal((await pendingWorkspaceWork(A)).scheduler, false);
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('app.workspace_id',$1,true)", [a.workspaceId]);
    await admin.query(`UPDATE ${schema}.result_outbox SET digest=$1,payload='{}' WHERE id=$2`, [
      'b'.repeat(64),
      id,
    ]);
    await admin.query('COMMIT');
  } finally {
    await admin.query('ROLLBACK');
  }
  assert.equal((await pendingWorkspaceWork(A)).scheduler, true);
});

test('idle sessions skip the full scheduler while expiry and uncertain actions still wake it', () => {
  const idle = { stopped: false, expiresAt: Date.now() + 60000, agentBusy: false, mode: 'human' };
  assert.equal(sessionNeedsMaintenance(idle), false);
  assert.equal(sessionNeedsMaintenance({ ...idle, expiresAt: 0 }), true);
  assert.equal(sessionNeedsMaintenance({ ...idle, agentBusy: true }), true);
  assert.equal(sessionNeedsMaintenance({ ...idle, agentBusy: true, mode: 'agent' }), false);
  assert.equal(sessionNeedsMaintenance({ ...idle, expiresAt: 0, stopped: true }), false);
});
