import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import { createApp } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { RECOVERY_PREFIX } from '../src/recovery/service.ts';
import { record } from '../shared/contracts/validation.ts';

void test('skill intent HTTP references enforce current worker, journal, permissions and single reservation', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_skill_intent_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  let member = true;
  const app = await createApp(
    {
      modelProvider: 'openai',
      model: 'fixture',
      agentConfigured: true,
      seconds: 900,
      port: 0,
      bridgeSecret: 'fixture',
      publicUrl: 'https://example.test',
      managedReadiness: true,
      durableResultStorage: true,
    },
    {
      dispatch: async () => 'workflow',
      terminate: async () => {},
      assertMembership: async () => {
        if (!member) throw new Error('Membership revoked');
      },
    },
    store,
  );
  t.after(async () => {
    member = true;
    await app.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const bot = await store.createBot(
    { name: 'Stored intent', enabledTools: ['skills_run'] },
    randomUUID(),
  );
  const task = await app.lab.submit(bot.id, 'Run the approved command');
  await app.lab.pump(bot.id);
  const dispatched = await store.task(task.id);
  assert.ok(dispatched.attemptId);
  const identity = { attemptId: dispatched.attemptId, executionId: randomUUID() };
  await app.lab.claimRun(task.id, {
    ...identity,
    modelConfiguration: { provider: 'openai', model: 'fixture', protocolVersion: 1 },
  });
  const loaded = await app.lab.taskRecovery(task.id, { ...identity, phase: 'load' });
  assert.equal(record(loaded).skillStartVersion, 2);
  const tool = {
    type: 'tool_use',
    id: 'command-one',
    name: 'run_command',
    input: {
      command: 'cd /home/bot/workspace; curl -sS https://api.render.com/v1/services | head -c 3000',
    },
  };
  const deliveryId = randomUUID();
  await app.lab.taskRecovery(
    task.id,
    { ...identity, phase: 'begin', key: 'model:0', input: [], deliveryId },
    { deliveryVersion: 2 },
  );
  await app.lab.taskRecovery(
    task.id,
    { ...identity, phase: 'complete', key: 'model:0', result: { content: [tool] }, deliveryId },
    { deliveryVersion: 2 },
  );
  await app.lab.taskRecovery(
    task.id,
    { ...identity, phase: 'begin', key: 'tool:0:0', input: tool, deliveryId: randomUUID() },
    { deliveryVersion: 2 },
  );
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  app.activate();
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const reference = { ...identity, callId: tool.id };
  const post = (value: unknown, authenticated = true, target = task.id) =>
    fetch(`http://127.0.0.1:${address.port}/internal/tasks/${target}/skill-start-v2`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authenticated ? { Authorization: 'Bearer fixture' } : {}),
      },
      body: JSON.stringify(value),
    });
  assert.equal((await post(reference, false)).status, 401);
  for (const input of [
    { ...reference, command: 'pwd' },
    { ...reference, args: { command: 'pwd' } },
    { ...reference, callId: 'another-call' },
    { ...reference, executionId: randomUUID() },
    { ...reference, attemptId: randomUUID() },
  ])
    assert.equal((await post(input)).ok, false);
  assert.equal((await post(reference, true, randomUUID())).ok, false);
  const original = await store.task(task.id);
  assert.ok(original.recovery);
  await store.saveTask({ ...original, recovery: { ...original.recovery, status: 'blocked' } });
  assert.equal((await post(reference)).ok, false);
  await store.saveTask(original);
  const receipt = record(await store.receipt(task.id, RECOVERY_PREFIX + 'tool:0:0'));
  await store.putRecoveryReceipt(task.id, RECOVERY_PREFIX + 'tool:0:0', {
    ...receipt,
    hash: 'wrong',
  });
  assert.equal((await post(reference)).ok, false);
  await store.putRecoveryReceipt(task.id, RECOVERY_PREFIX + 'tool:0:0', receipt);
  member = false;
  assert.equal((await post(reference)).ok, false);
  member = true;
  const savedBot = await store.bot(bot.id);
  await store.saveBot({ ...savedBot, enabledTools: [] });
  assert.equal((await post(reference)).ok, false);
  await store.saveBot(savedBot);
  assert.equal(await store.skillOperation(task.id, tool.id), undefined);
  const result = await post(reference);
  assert.equal(result.status, 200);
  assert.equal(record(await result.json()).completed, false);
  const saved = await store.skillOperation(task.id, tool.id);
  assert.equal(saved?.args.command, tool.input.command);
  assert.equal(saved?.status, 'reserved');
  assert.equal((await post(reference)).ok, false, 'An uncertain start is never repeated');
});
