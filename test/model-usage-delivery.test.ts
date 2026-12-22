import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import { createApp } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { executeBotTask } from '../src/task-worker.ts';
import { relay } from '../src/worker-relay.ts';
import type { UsageReport } from '../shared/contracts/model.ts';

const usage: UsageReport = {
  provider: 'openai',
  model: 'fixture',
  known: true,
  inputTokens: 10,
  outputTokens: 5,
  totalTokens: 15,
};
async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_usage_delivery_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const secret = 'usage-http-fixture-'.repeat(3);
  const app = await createApp(
    {
      modelProvider: 'openai',
      model: 'fixture',
      agentConfigured: true,
      seconds: 900,
      port: 0,
      bridgeSecret: secret,
      publicUrl: 'https://example.test',
      managedReadiness: true,
    },
    { dispatch: async () => 'workflow', terminate: async () => {} },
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
  const task = await app.lab.submit('scout', 'Confirm usage receipt');
  await app.lab.pump(task.botId);
  const pending = await store.task(task.id);
  assert.ok(pending.attemptId);
  const identity = { attemptId: pending.attemptId, executionId: 'usage-worker' };
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  app.activate();
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const post = (operation: string, input: unknown, authenticated = true) =>
    fetch(`${base}/internal/tasks/${task.id}/${operation}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authenticated ? { Authorization: `Bearer ${secret}` } : {}),
      },
      body: JSON.stringify(input),
    });
  const claim = () =>
    app.lab.claimRun(task.id, {
      ...identity,
      modelConfiguration: { provider: 'openai', model: 'fixture', protocolVersion: 1 },
    });
  return { store, app, task, identity, base, secret, post, claim };
}

void test('usage-v2 authenticates, validates model attempts, and counts each exact receipt once', async (t) => {
  const { store, task, identity, post, claim } = await fixture(t);
  await claim();
  const payload = { ...identity, kind: 'usage', metadata: { turn: 0, usage } };
  assert.equal((await post('usage-v2', payload, false)).status, 401);
  assert.equal((await post('usage-v3', payload)).status, 404);
  assert.equal((await post('usage-v2', { ...payload, kind: 'reply' })).status, 400);
  assert.equal((await post('usage-v2', { ...payload, executionId: 'stale' })).status, 400);
  for (const modelAttempt of [-1, 3, 1.5, '1', false, null]) {
    assert.equal(
      (
        await post('usage-v2', {
          ...payload,
          metadata: { ...payload.metadata, modelAttempt },
        })
      ).status,
      400,
    );
  }
  assert.deepEqual((await store.task(task.id)).modelUsage ?? {}, {});
  assert.deepEqual(
    await Promise.all([
      post('usage-v2', payload).then((response) => response.status),
      post('usage-v2', payload).then((response) => response.status),
    ]),
    [200, 200],
  );
  assert.equal(
    (
      await post('usage-v2', {
        ...payload,
        metadata: { ...payload.metadata, modelAttempt: 0 },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await post('usage-v2', {
        ...payload,
        metadata: { turn: 0, usage: { ...usage, inputTokens: 11, totalTokens: 16 } },
      })
    ).status,
    400,
  );
  for (const modelAttempt of [1, 2]) {
    const next = { ...payload, metadata: { ...payload.metadata, modelAttempt } };
    assert.equal((await post('usage-v2', next)).status, 200);
    assert.equal((await post('usage-v2', next)).status, 200);
  }
  const receipts = (await store.task(task.id)).modelUsage ?? {};
  assert.deepEqual(Object.keys(receipts).sort(), [
    `${identity.attemptId}:0`,
    `${identity.attemptId}:0:1`,
    `${identity.attemptId}:0:2`,
  ]);
  assert.equal(
    Object.values(receipts).reduce((sum, item) => sum + (item.totalTokens ?? 0), 0),
    45,
  );
});

void test('recovery-v2 negotiates capability and binds replay to authenticated current task context', async (t) => {
  const { store, task, identity, post, claim } = await fixture(t);
  await claim();
  const load = { ...identity, phase: 'load' };
  assert.equal((await post('recovery-v2', load, false)).status, 401);
  assert.equal((await post('recovery-v4', load)).status, 404);
  assert.equal((await post('recovery-v2', { phase: 'load' })).status, 400);
  for (const route of ['recovery', 'recovery-v2']) {
    const response = await post(route, load);
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assert.deepEqual(body, { checkpoint: null, revision: 0, deliveryVersion: 2 });
  }
  const begin = {
    ...identity,
    phase: 'begin',
    key: 'model:0',
    deliveryId: randomUUID(),
    input: { prompt: 'hello' },
  };
  assert.equal((await post('recovery-v2', begin)).status, 200);
  assert.equal((await post('recovery-v2', begin)).status, 200);
  assert.equal((await post('recovery', { ...begin, deliveryVersion: 2 })).status, 400);
  const complete = {
    ...identity,
    phase: 'complete',
    key: 'model:0',
    deliveryId: begin.deliveryId,
    result: { text: 'done' },
  };
  assert.equal((await post('recovery-v2', complete)).status, 200);
  assert.equal((await post('recovery-v2', complete)).status, 200);
  assert.equal((await post('recovery-v2', { ...complete, executionId: 'stale' })).status, 400);
  assert.equal((await store.task(task.id)).recovery?.operations, 1);
  assert.equal(
    (await store.task(task.id)).recovery?.bytes,
    Buffer.byteLength(JSON.stringify(complete.result)),
  );
});

for (const failures of [1, 99]) {
  void test(`lost usage acknowledgement retries exactly with ${failures === 1 ? 'successful delivery' : 'bounded failure'} and no model rerun`, async (t) => {
    const { store, task, identity, base, secret } = await fixture(t);
    const bodies: string[] = [];
    let models = 0;
    const request: typeof fetch = async (url, init) => {
      const response = await fetch(url, init);
      const path = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (path.endsWith('/usage-v2')) {
        assert.equal(response.status, 200);
        assert.equal(typeof init?.body, 'string');
        if (typeof init?.body !== 'string') throw new Error('Missing request body');
        bodies.push(init.body);
        if (bodies.length <= failures) {
          await response.body?.cancel();
          throw new TypeError('Acknowledgement lost');
        }
      }
      return response;
    };
    const run = executeBotTask({
      taskId: task.id,
      attemptId: identity.attemptId,
      durable: true,
      modelIdentity: { provider: 'openai', model: 'fixture' },
      wait: async () => {},
      request: (op, input) =>
        relay(`tasks/${task.id}`, op, input, undefined, {
          env: { RELAY_URL: base, BRIDGE_SECRET: secret },
          request,
        }),
      modelRequest: async (_messages, _state, { onUsage } = {}) => {
        models++;
        await onUsage?.(usage);
        return { content: [{ type: 'text', text: 'Confirmed' }], stop_reason: 'end_turn' };
      },
    });
    if (failures === 1) assert.deepEqual(await run, { text: 'Confirmed' });
    else await assert.rejects(run, /could not be confirmed/);
    assert.equal(models, 1);
    assert.equal(bodies.length, failures === 1 ? 2 : 3);
    assert.ok(bodies.every((body) => body === bodies[0]));
    const receipts = Object.values((await store.task(task.id)).modelUsage ?? {});
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.totalTokens, 15);
  });
}
