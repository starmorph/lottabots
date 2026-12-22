import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { testStore } from './helpers/model-database.ts';
import { createApp } from '../src/server.ts';

async function fixture(t: TestContext) {
  const store = await testStore(t);
  store.defaultModel = { provider: 'openai', model: 'test-model' };
  let member = true;
  const app = await createApp(
    {
      agentConfigured: true,
      executionEnabled: false,
      seconds: 900,
      port: 0,
      bridgeSecret: 'fixture-worker',
      publicUrl: 'https://example.test',
      managedReadiness: true,
    },
    {
      dispatch: async () => {
        throw new Error('No dispatch in progress tests');
      },
      terminate: async () => {},
      authenticate: async (request) =>
        request.headers.authorization === 'Bearer operator'
          ? { id: 'operator', expiresAt: Date.now() + 60000 }
          : null,
      assertMembership: async () => {
        if (!member) throw new Error('Membership revoked');
      },
    },
    store,
  );
  t.after(async () => {
    member = true;
    await app.close();
  });
  const bot = await store.createBot({ name: 'Streaming bot', enabledTools: [] }, randomUUID());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  app.activate();
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const open = (
    id = bot.id,
    headers: Record<string, string> = { Authorization: 'Bearer operator' },
  ) => fetch(`${url}/api/bots/${id}/progress`, { headers });
  return {
    app,
    store,
    bot,
    open,
    url,
    revoke() {
      member = false;
    },
  };
}

test('public progress route rejects anonymous, stale-session, missing and deleting bots before streaming', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.open(f.bot.id, {})).status, 401);
  assert.equal(
    (await f.open(f.bot.id, { Authorization: 'Bearer operator', 'X-Render-Bots-Session': 'stale' }))
      .status,
    401,
  );
  const missing = await f.open('missing');
  assert.equal(missing.status, 400);
  assert.doesNotMatch(missing.headers.get('content-type') ?? '', /event-stream/);
  await f.store.query(
    "UPDATE bots SET json=json || jsonb_build_object('deletingAt',1) WHERE id=$1",
    [f.bot.id],
  );
  const deleting = await f.open();
  assert.equal(deleting.status, 400);
  assert.doesNotMatch(deleting.headers.get('content-type') ?? '', /event-stream/);
});

test('public logout closes an authorized stream and later persisted replies cannot escape it', async (t) => {
  const f = await fixture(t);
  const task = await f.store.createTask(f.bot.id, 'private prompt');
  await f.store.saveTask({
    ...task,
    status: 'running',
    partialReply: {
      id: `reply-${task.id}-0`,
      text: 'before logout',
      turn: 0,
      state: 'streaming',
      updatedAt: 1,
    },
  });
  const response = await f.open(f.bot.id, {
    Authorization: 'Bearer operator',
    'X-Render-Bots-Session': encodeURIComponent(JSON.stringify(['local', 'local', 0])),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /before logout/);
  const logout = await fetch(`${f.url}/api/auth/logout`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer operator',
      Origin: 'https://example.test',
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(logout.status, 200);
  assert.equal((await f.open()).status, 401);
  await f.store.saveTask({
    ...task,
    status: 'completed',
    partialReply: {
      id: `reply-${task.id}-0`,
      text: 'after logout',
      turn: 0,
      state: 'complete',
      updatedAt: 2,
    },
  });
  assert.equal((await reader.read()).done, true);
});

test('public stream rechecks membership before delivering changed data', async (t) => {
  const f = await fixture(t);
  const task = await f.store.createTask(f.bot.id, 'private prompt');
  await f.store.saveTask({ ...task, status: 'running' });
  const response = await f.open();
  const reader = response.body!.getReader();
  await reader.read();
  f.revoke();
  await f.store.saveTask({ ...task, status: 'running' });
  const invalid = new TextDecoder().decode((await reader.read()).value);
  assert.match(invalid, /session-invalid/);
  assert.doesNotMatch(invalid, /private prompt/);
  assert.equal((await reader.read()).done, true);
});
