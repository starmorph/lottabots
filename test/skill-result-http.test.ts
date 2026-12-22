import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import { createApp } from '../src/server.ts';
import { Store } from '../src/store.ts';

void test('versioned skill result HTTP acknowledgements authenticate, reject uncertain execution and commit once', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_skill_http_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const secret = 'receipt-http-fixture-'.repeat(3),
    terminated: string[] = [];
  const app = await createApp(
    {
      agentConfigured: true,
      seconds: 900,
      port: 0,
      bridgeSecret: secret,
      publicUrl: 'https://example.test',
      managedReadiness: true,
    },
    {
      dispatch: async () => 'workflow',
      terminate: async (id) => {
        terminated.push(id);
      },
    },
    store,
  );
  t.after(async () => {
    try {
      await app.close();
    } finally {
      await store.close();
      try {
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await admin.end();
      }
    }
  });
  const bot = await store.createBot(
    { name: 'HTTP receipt', enabledTools: ['skills_run', 'files'] },
    randomUUID(),
  );
  const task = await app.lab.submit(bot.id, 'Run the requested command');
  await app.lab.pump(bot.id);
  const pending = await store.task(task.id);
  assert.ok(pending.attemptId);
  const identity = { attemptId: pending.attemptId, executionId: 'http-worker' };
  await app.lab.claimRun(task.id, identity);
  const call = {
    ...identity,
    callId: 'http-result',
    name: 'run_command',
    args: { command: 'printf done' },
  };
  assert.deepEqual(await app.lab.skillStart(task.id, call), {
    completed: false,
    acknowledgementVersion: 1,
  });
  await app.lab.requestWorkspace(task.id, {
    ...identity,
    callId: call.callId,
    reason: 'Requested command',
  });
  const session = app.lab.desktop(bot.id);
  assert.ok(session);
  session.sandboxId = 'sandbox-http-fixture';
  session.workspaceReady = true;
  await app.lab.skillInput(task.id, call);
  const payload = {
    ...identity,
    callId: call.callId,
    stdout: 'done',
    exitCode: 0,
    files: [{ path: 'result.txt', base64: Buffer.from('durable file').toString('base64') }],
    outputs: [
      {
        name: 'result.txt',
        mime: 'text/plain',
        base64: Buffer.from('artifact').toString('base64'),
      },
    ],
  };
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  app.activate();
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const post = (operation: string, input: unknown, authenticated = true) =>
    fetch(`http://127.0.0.1:${address.port}/internal/tasks/${task.id}/${operation}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authenticated ? { Authorization: `Bearer ${secret}` } : {}),
      },
      body: JSON.stringify(input),
    });
  assert.equal((await post('skill-result-v1', payload, false)).status, 401);
  for (const uncertain of [true, false])
    assert.equal((await post('skill-result-v1', { ...payload, uncertain })).status, 400);
  assert.equal((await post('skill-result-v2', payload)).status, 400);
  assert.equal((await store.skillOperation(task.id, call.callId)).status, 'running');
  assert.deepEqual(session.skillBusy, { taskId: task.id, callId: call.callId });
  assert.equal(session.stopped, false);
  assert.deepEqual(terminated, []);
  assert.equal((await store.artifacts()).length, 0);
  assert.deepEqual(await app.lab.files.snapshot(bot.id), []);

  const first = await post('skill-result-v1', payload);
  assert.equal(first.status, 200);
  const receipt: unknown = await first.json();
  const second = await post('skill-result-v1', payload);
  assert.equal(second.status, 200);
  const replay: unknown = await second.json();
  assert.deepEqual(replay, receipt);
  assert.equal((await store.artifacts()).length, 1);
  assert.equal(
    (await store.chats(bot.id)).filter((message) => message.kind === 'artifact').length,
    1,
  );
  assert.equal((await app.lab.files.snapshot(bot.id)).length, 1);
  assert.equal(session.skillBusy, null);
  assert.equal(session.stopped, false);
  assert.deepEqual(terminated, []);
});
