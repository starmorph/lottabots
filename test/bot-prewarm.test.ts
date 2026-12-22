import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { testStore } from './helpers/model-database.ts';
import { createApp } from '../src/server.ts';
import type { RuntimeConfig } from '../src/runtime-types.ts';
import { prewarmWhenVisible } from '../web/lib/use-bot-prewarm.ts';
import { hostedConfig } from '../src/hosted/config.ts';

async function fixture(
  t: TestContext,
  options: {
    config?: Partial<RuntimeConfig>;
    dispatch?: (name: string) => Promise<void>;
  } = {},
) {
  const store = await testStore(t);
  store.defaultModel = { provider: 'openai', model: 'test-model' };
  let member = true;
  const dispatches: string[] = [];
  const secret = 'prewarm-worker-fixture';
  const app = await createApp(
    {
      agentConfigured: true,
      agentPrewarmEnabled: true,
      seconds: 900,
      port: 0,
      bridgeSecret: secret,
      publicUrl: 'https://example.test',
      managedReadiness: true,
      ...options.config,
    },
    {
      dispatch: async (name) => {
        dispatches.push(name);
        await options.dispatch?.(name);
        return randomUUID();
      },
      terminate: async () => {},
      authenticate: async (req) =>
        req.headers.authorization === 'Bearer operator-fixture'
          ? { id: 'operator-fixture', expiresAt: Date.now() + 60000 }
          : null,
      assertMembership: async () => {
        if (!member) throw new Error('Membership revoked');
      },
    },
    store,
  );
  t.after(async () => {
    member = true;
    app.lab.closing = false;
    await app.close();
  });
  const bot = await store.createBot({ name: 'Warm chat', enabledTools: [] }, randomUUID());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  app.activate();
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const post = (path: string, body: unknown = {}, authenticated = true, internal = false) =>
    fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST',
      headers: {
        Origin: 'https://example.test',
        'Content-Type': 'application/json',
        ...(authenticated
          ? { Authorization: `Bearer ${internal ? secret : 'operator-fixture'}` }
          : {}),
      },
      body: JSON.stringify(body),
    });
  const prewarm = () => post(`/api/bots/${bot.id}/prewarm`);
  const ready = async () => {
    const session = app.lab.desktop(bot.id);
    assert.ok(session);
    assert.equal(
      (
        await post(
          `/internal/${session.id}/sandbox`,
          { sandboxId: 'sbx-prewarmfixture' },
          true,
          true,
        )
      ).status,
      200,
    );
    assert.equal(
      (await post(`/internal/${session.id}/workspace-ready`, {}, true, true)).status,
      200,
    );
    return session;
  };
  return {
    store,
    app,
    bot,
    dispatches,
    post,
    prewarm,
    ready,
    revoke: () => {
      member = false;
    },
  };
}

test('bot prewarm authenticates, creates no task or desktop, and never renews an existing workspace', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post(`/api/bots/${f.bot.id}/prewarm`, {}, false)).status, 401);
  assert.equal((await f.post(`/api/bots/${f.bot.id}/prewarm`, { prompt: 'Do work' })).status, 400);
  assert.equal(f.dispatches.length, 0);
  const response = await f.prewarm();
  assert.equal(response.status, 200);
  const session = f.app.lab.desktop(f.bot.id);
  assert.ok(session);
  assert.deepEqual(await response.json(), { status: 'starting', workspaceId: session.id });
  assert.equal(session.computerRequested, false);
  assert.equal(session.agentBusy, false);
  assert.equal(session.createdForTaskId, undefined);
  assert.equal((await f.store.tasks(f.bot.id)).length, 0);
  const expiresAt = session.expiresAt;
  await f.ready();
  for (let i = 0; i < 3; i++)
    assert.deepEqual(await (await f.prewarm()).json(), {
      status: 'ready',
      workspaceId: session.id,
    });
  assert.equal(session.expiresAt, expiresAt);
  assert.deepEqual(f.dispatches, ['start-workspace']);
  assert.equal((await f.app.lab.state()).agentPrewarmEnabled, true);
});

for (const config of [
  { agentPrewarmEnabled: false },
  { agentPrewarmEnabled: undefined },
  { executionEnabled: false },
  { agentConfigured: false },
]) {
  test(`prewarm remains disabled for ${JSON.stringify(config)}`, async (t) => {
    const f = await fixture(t, { config });
    assert.deepEqual(await (await f.prewarm()).json(), { status: 'disabled' });
    assert.equal(f.app.lab.sessions.size, 0);
    assert.equal(f.dispatches.length, 0);
    assert.equal((await f.app.lab.state()).agentPrewarmEnabled, false);
  });
}

test('concurrent prewarm and task startup share one workspace while task ownership remains fenced', async (t) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture(t, {
    dispatch: async (name) => {
      if (name === 'start-workspace') {
        started.resolve();
        await release.promise;
      }
    },
  });
  const warming = f.app.lab.prewarmBot(f.bot.id);
  await started.promise;
  const again = f.app.lab.prewarmBot(f.bot.id);
  const task = await f.app.lab.submit(f.bot.id, 'Hello');
  await f.app.lab.pump(f.bot.id);
  const pending = await f.store.task(task.id);
  const identity = { attemptId: pending.attemptId, executionId: randomUUID() };
  await f.app.lab.claimRun(task.id, { ...identity, durable: true });
  const attaching = f.app.lab.requestWorkspace(
    task.id,
    {
      ...identity,
      callId: 'agent-start',
      reason: 'Run the agent',
    },
    false,
    true,
  );
  release.resolve();
  await Promise.all([warming, again, attaching]);
  const session = await f.ready();
  assert.equal((await f.store.task(task.id)).sessionId, session.id);
  assert.deepEqual((await f.store.task(task.id)).agentWorkspace, {
    sessionId: session.id,
    ready: true,
    usedTools: false,
  });
  assert.equal(session.computerRequested, false);
  assert.equal((await f.app.lab.taskContext(task.id, identity)).desktop, null);
  assert.equal(f.dispatches.filter((name) => name === 'start-workspace').length, 1);
  await f.app.lab.pause(f.bot.id);
  await assert.rejects(f.app.lab.taskContext(task.id, identity), /no longer owns/);
});

test('uncertain prewarm dispatch is not retried when a bot is reopened', async (t) => {
  const f = await fixture(t, {
    dispatch: async () => {
      throw new Error('Dispatch response lost');
    },
  });
  for (let i = 0; i < 3; i++)
    assert.deepEqual(await (await f.prewarm()).json(), { status: 'unavailable' });
  assert.deepEqual(f.dispatches, ['start-workspace']);
  assert.equal((await f.store.tasks(f.bot.id)).length, 0);
});

test('prewarm rejects revoked membership and shutdown before allocating compute', async (t) => {
  const f = await fixture(t);
  f.app.lab.closing = true;
  await assert.rejects(f.app.lab.prewarmBot(f.bot.id), /stopping/);
  f.app.lab.closing = false;
  f.revoke();
  await assert.rejects(f.app.lab.prewarmBot(f.bot.id), /revoked/);
  assert.deepEqual(f.dispatches, []);
});

test('expired prewarm sessions are not renewed and replacement requires confirmed cleanup', async (t) => {
  const f = await fixture(t);
  await f.prewarm();
  const session = await f.ready();
  session.expiresAt = Date.now() - 1;
  assert.deepEqual(await (await f.prewarm()).json(), { status: 'unavailable' });
  assert.deepEqual(f.dispatches, ['start-workspace']);
  await f.app.lab.stop(session, false);
  session.cleanupConfirmed = false;
  assert.deepEqual(await (await f.prewarm()).json(), { status: 'unavailable' });
  session.cleanupConfirmed = true;
  assert.equal((await f.prewarm()).status, 200);
  assert.notEqual(f.app.lab.desktop(f.bot.id)?.id, session.id);
  assert.equal(f.dispatches.length, 2);
});

test('hosted prewarming is opt-in independently of model and execution configuration', () => {
  const env = {
    DATABASE_URL: 'postgresql://db.example/bots',
    APP_URL: 'https://bots.example',
    BRIDGE_SECRET: 'b'.repeat(40),
    WORKFLOW_SLUG: 'bots',
    APP_PASSWORD: 'fixture-password-long',
    AGENT_CONFIGURED: 'true',
  };
  assert.equal(hostedConfig(env).app.agentPrewarmEnabled, false);
  assert.equal(
    hostedConfig({ ...env, AGENT_PREWARM_ENABLED: 'true' }).app.agentPrewarmEnabled,
    true,
  );
});

class Page extends EventTarget {
  visibilityState = 'visible';
  visible(value: boolean) {
    this.visibilityState = value ? 'visible' : 'hidden';
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

test('bot-open prewarm debounces selection, waits for visibility, and attempts only once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = new Page();
  let requests = 0;
  const cancelled = prewarmWhenVisible(async () => {
    requests++;
  }, page);
  t.mock.timers.tick(499);
  cancelled();
  t.mock.timers.tick(1000);
  assert.equal(requests, 0);
  page.visible(false);
  const cleanup = prewarmWhenVisible(async () => {
    requests++;
    throw new Error('Lost response');
  }, page);
  t.mock.timers.tick(1000);
  assert.equal(requests, 0);
  page.visible(true);
  t.mock.timers.tick(499);
  assert.equal(requests, 0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(requests, 1);
  page.visible(false);
  page.visible(true);
  t.mock.timers.tick(1000);
  assert.equal(requests, 1);
  cleanup();
});

test('prewarm refuses deleting and unknown bots before starting their lifecycle', async (t) => {
  const f = await fixture(t);
  await f.store.saveBot({ ...f.bot, deletingAt: Date.now() });
  const response = await f.prewarm();
  assert.equal(response.status, 400);
  assert.match(JSON.stringify(await response.json()), /being deleted/);
  await assert.rejects(f.app.lab.prewarmBot(f.bot.id), /being deleted/);
  assert.equal((await f.post('/api/bots/missing-prewarm-bot/prewarm')).status, 400);
  assert.equal(f.app.lab.sessions.size, 0);
  assert.deepEqual(f.dispatches, []);
});

test('recovering an interrupted command unblocks only its queued successor after confirmed sandbox cleanup', async (t) => {
  const f = await fixture(t);
  await f.prewarm();
  const session = await f.ready();
  const old = await f.app.lab.submit(f.bot.id, 'write a file');
  await f.app.lab.pump(f.bot.id);
  const started = await f.store.task(old.id);
  await f.store.saveTask({ ...started, sessionId: session.id });
  session.skillBusy = { taskId: old.id, callId: 'old-write' };
  const next = await f.app.lab.submit(f.bot.id, 'u there?');
  const recover = (taskId: string) =>
    f.post(`/api/bots/${f.bot.id}/recover-sandbox`, { sessionId: session.id, taskId });
  assert.equal((await recover(old.id)).ok, false);
  await f.app.lab.sendNow(next.id);
  await f.app.lab.pump(f.bot.id);
  assert.equal((await f.store.task(next.id)).status, 'queued');
  assert.equal(
    (await f.app.lab.state()).bots.find((b) => b.id === f.bot.id)?.workspace?.blockedByCommand,
    old.id,
  );
  assert.equal((await recover('')).ok, false);
  assert.equal((await recover(next.id)).ok, false);
  assert.equal(session.stopped, false);
  assert.equal((await recover(old.id)).status, 200);
  assert.equal(session.cleanupConfirmed, true);
  session.cleanupConfirmed = false;
  await f.app.lab.pump(f.bot.id);
  assert.equal((await f.store.task(next.id)).status, 'queued');
  session.cleanupConfirmed = true;
  await f.app.lab.pump(f.bot.id);
  await f.app.lab.pump(f.bot.id);
  assert.equal((await f.store.task(next.id)).status, 'dispatching');
  assert.equal((await f.store.task(old.id)).status, 'interrupted');
  assert.deepEqual(f.dispatches, ['start-workspace', 'run-bot', 'run-bot']);
});
