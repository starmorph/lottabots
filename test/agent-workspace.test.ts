import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { testStore } from './helpers/model-database.ts';
import { createApp } from '../src/server.ts';
import { continuationCandidate } from '../src/recovery/eligibility.ts';

async function fixture(t: TestContext, { commands = false, failDispatch = false } = {}) {
  const store = await testStore(t);
  store.defaultModel = { provider: 'openai', model: 'test-model' };
  const secret = 'agent-workspace-test-secret';
  const dispatches: string[] = [];
  let member = true;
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
      dispatch: async (name) => {
        dispatches.push(name);
        if (name === 'start-workspace' && failDispatch) throw new Error('Unknown dispatch outcome');
        return randomUUID();
      },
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
  });
  const bot = await store.createBot(
    { name: 'Sandbox agent', enabledTools: commands ? ['skills_run'] : [] },
    randomUUID(),
  );
  const created = await app.lab.submit(bot.id, 'Chat without opening the desktop');
  await app.lab.pump(bot.id);
  const task = await store.task(created.id);
  assert.ok(task.attemptId);
  const identity = { attemptId: task.attemptId, executionId: randomUUID() };
  await app.lab.claimRun(task.id, { ...identity, durable: true });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  app.activate();
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const post = (path: string, input: unknown, authenticated = true) =>
    fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authenticated ? { Authorization: `Bearer ${secret}` } : {}),
      },
      body: JSON.stringify(input),
    });
  const request = { ...identity, callId: 'agent-runtime', reason: 'Run the agent in its sandbox' };
  const allocate = () => post(`/internal/tasks/${task.id}/agent-workspace`, request);
  const ready = async () => {
    const session = app.lab.desktop(bot.id);
    assert.ok(session);
    assert.equal(
      (await post(`/internal/${session.id}/sandbox`, { sandboxId: 'sbx-agentfixture' })).status,
      200,
    );
    assert.equal((await post(`/internal/${session.id}/workspace-ready`, {})).status, 200);
    return session;
  };
  const checkpoint = async () => {
    const loaded = await app.lab.taskRecovery(task.id, { ...identity, phase: 'load' });
    await app.lab.taskRecovery(task.id, {
      ...identity,
      phase: 'checkpoint',
      revision: loaded.revision,
      checkpoint: {
        turn: 0,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Confirmed chat' }] }],
        attachmentsLoaded: true,
      },
    });
  };
  return {
    store,
    app,
    bot,
    task,
    identity,
    request,
    post,
    allocate,
    ready,
    checkpoint,
    dispatches,
    revoke: () => {
      member = false;
    },
  };
}

test('agent workspace authenticates and allocates chat compute without granting tools or starting a desktop', async (t) => {
  const f = await fixture(t);
  const route = `/internal/tasks/${f.task.id}/agent-workspace`;
  assert.equal((await f.post(route, f.request, false)).status, 401);
  assert.equal((await f.post(route, { ...f.request, executionId: 'stale' })).status, 400);
  assert.equal(f.app.lab.sessions.size, 0);
  assert.equal((await f.allocate()).status, 200);
  const session = f.app.lab.desktop(f.bot.id);
  assert.ok(session);
  assert.equal(session.computerRequested, false);
  assert.equal(session.startAuthorization?.purpose, 'agent');
  assert.equal((await f.store.task(f.task.id)).agentWorkspace?.ready, false);
  assert.equal(
    (await f.post(`/internal/tasks/${f.task.id}/workspace`, { ...f.request, purpose: 'agent' }))
      .status,
    400,
  );
  await assert.rejects(
    f.app.lab.requestComputer(f.task.id, f.request),
    /permission|enabled|allow/i,
  );
  await f.ready();
  const current = await f.store.task(f.task.id);
  assert.deepEqual(current.agentWorkspace, {
    sessionId: session.id,
    ready: true,
    usedTools: false,
  });
  const context = await f.app.lab.taskContext(f.task.id, f.identity);
  assert.equal(context.desktop, null);
  assert.equal(context.workspace?.sandboxId, 'sbx-agentfixture');
  assert.equal(context.workspace?.ready, true);
  assert.equal((await f.allocate()).status, 200);
  assert.equal(f.dispatches.filter((name) => name === 'start-workspace').length, 1);
});

test('membership and task cancellation fence agent startup and its late readiness callback', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.allocate()).status, 200);
  const session = f.app.lab.desktop(f.bot.id);
  assert.ok(session);
  await f.app.lab.pause(f.bot.id);
  assert.equal((await f.post(`/internal/${session.id}/workspace-ready`, {})).status, 400);
  assert.equal((await f.store.task(f.task.id)).agentWorkspace?.ready, false);
  f.revoke();
  await assert.rejects(f.app.lab.requestWorkspace(f.task.id, f.request, false, true), /revoked/);
  assert.equal(f.dispatches.filter((name) => name === 'start-workspace').length, 1);
});

test('uncertain startup is neither redispatched nor eligible for saved-work continuation', async (t) => {
  const f = await fixture(t, { failDispatch: true });
  await f.checkpoint();
  assert.equal((await f.allocate()).status, 400);
  assert.equal((await f.allocate()).status, 400);
  const failed = await f.store.task(f.task.id);
  assert.equal(continuationCandidate(failed).canResume, false);
  assert.equal(f.dispatches.filter((name) => name === 'start-workspace').length, 1);
});

test('confirmed agent-only residency can continue saved chat after sandbox loss and fences the old worker', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.allocate()).status, 200);
  const session = await f.ready();
  await f.checkpoint();
  await f.app.lab.stop(session);
  const interrupted = await f.store.task(f.task.id);
  assert.equal(continuationCandidate(interrupted).canResume, true);
  const resumed = await f.app.lab.resumeTask(f.task.id, {
    revision: interrupted.recovery?.revision,
  });
  assert.equal(resumed.sessionId, null);
  assert.equal(resumed.workspaceRequest, undefined);
  assert.equal(resumed.agentWorkspace, undefined);
  await f.app.lab.pump(f.bot.id);
  const dispatched = await f.store.task(f.task.id);
  const identity = { attemptId: dispatched.attemptId, executionId: randomUUID() };
  await f.app.lab.claimRun(f.task.id, { ...identity, durable: true });
  await assert.rejects(f.app.lab.taskContext(f.task.id, f.identity), /no longer owns/);
  await f.app.lab.requestWorkspace(f.task.id, { ...f.request, ...identity }, false, true);
  assert.notEqual(f.app.lab.desktop(f.bot.id)?.id, session.id);
  const saved = await f.app.lab.taskRecovery(f.task.id, { ...identity, phase: 'load' });
  assert.deepEqual(saved.checkpoint, {
    turn: 0,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Confirmed chat' }] }],
    attachmentsLoaded: true,
  });
});

test('releasing a command payload permanently excludes agent residency from chat-only continuation', async (t) => {
  const f = await fixture(t, { commands: true });
  assert.equal((await f.allocate()).status, 200);
  await f.ready();
  await f.checkpoint();
  const operation = {
    ...f.identity,
    callId: 'command',
    name: 'run_command',
    args: { command: 'printf done' },
  };
  await f.app.lab.skillStart(f.task.id, operation);
  // An already allocated sandbox does not need another workspace request.
  await f.app.lab.skillInput(f.task.id, operation);
  assert.equal((await f.store.task(f.task.id)).agentWorkspace?.usedTools, true);
  assert.equal((await f.allocate()).status, 200);
  assert.equal((await f.store.task(f.task.id)).agentWorkspace?.usedTools, true);
  await f.app.lab.pause(f.bot.id);
  const interrupted = await f.store.task(f.task.id);
  assert.equal(continuationCandidate(interrupted).canResume, false);
  await assert.rejects(
    f.app.lab.resumeTask(f.task.id, { revision: interrupted.recovery?.revision }),
    /sandbox/,
  );
});

test('a new durable turn can reuse a ready sandbox but cannot take over an unconfirmed startup', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.allocate()).status, 200);
  const session = f.app.lab.desktop(f.bot.id);
  assert.ok(session);
  const fresh = { ...f.identity, executionId: randomUUID() };
  await f.app.lab.claimRun(f.task.id, { ...fresh, durable: true, recoveryTurn: 0 });
  await assert.rejects(
    f.app.lab.requestWorkspace(f.task.id, { ...f.request, ...fresh }, false, true),
    /earlier execution/,
  );
  await assert.rejects(f.app.lab.authorizeWorkspaceStart(session), /no longer owns/);
  assert.equal((await f.post(`/internal/${session.id}/workspace-ready`, {})).status, 400);
  assert.equal(f.dispatches.filter((name) => name === 'start-workspace').length, 1);
});

test('ready agent sandboxes are reused across durable claims and new user tasks without desktop startup', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.allocate()).status, 200);
  const session = await f.ready();
  const fresh = { ...f.identity, executionId: randomUUID() };
  await f.app.lab.claimRun(f.task.id, { ...fresh, durable: true, recoveryTurn: 0 });
  await f.app.lab.requestWorkspace(f.task.id, { ...f.request, ...fresh }, false, true);
  assert.equal(f.app.lab.desktop(f.bot.id)?.id, session.id);
  await f.app.lab.finishRun(f.task.id, { ...fresh, text: 'First task done' });
  const next = await f.app.lab.submit(f.bot.id, 'A new chat message');
  await f.app.lab.pump(f.bot.id);
  const nextTask = await f.store.task(next.id);
  const nextIdentity = { attemptId: nextTask.attemptId, executionId: randomUUID() };
  await f.app.lab.claimRun(next.id, { ...nextIdentity, durable: true });
  await f.app.lab.requestWorkspace(next.id, { ...f.request, ...nextIdentity }, false, true);
  assert.equal(f.app.lab.desktop(f.bot.id)?.id, session.id);
  assert.equal(session.computerRequested, false);
  assert.deepEqual((await f.store.task(next.id)).agentWorkspace, {
    sessionId: session.id,
    ready: true,
    usedTools: false,
  });
  assert.equal(f.dispatches.filter((name) => name === 'start-workspace').length, 1);
  await assert.rejects(f.app.lab.taskContext(f.task.id, fresh), /no longer owns/);
});
