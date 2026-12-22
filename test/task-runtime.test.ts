import test from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './helpers/model-database.ts';
import { TaskRuntime } from '../src/runtime/tasks.ts';
import { RuntimeGuard } from '../src/runtime/guard.ts';

// Exercise the production interface with real storage, without constructing Lab,
// connectors, document processors, or a desktop session registry.
test('task runtime serializes dispatch, fences claims and rejects effects after pause', async t => {
  const store = await testStore(t);
  let authorized = true;
  let closing = false;
  const dispatched: string[] = [];
  const guard = new RuntimeGuard({
    atomic: fn => store.transaction(fn),
    assertExecution: () => { if (closing) throw new Error('App is stopping'); },
    assertMembership: async () => { if (!authorized) throw new Error('Membership revoked'); },
  });
  const runtime = new TaskRuntime({
    store, guard, config: { agentConfigured: true },
    isClosing: () => closing,
    assertMembership: async () => { if (!authorized) throw new Error('Membership revoked'); },
    authorizeRoutine: async () => {},
    dispatch: async (_name, id) => { assert.equal(typeof id, 'string'); dispatched.push(String(id)); return 'fixture-run'; },
    resultFailure: async () => undefined,
    workspaces: {
      busy: () => false, authorize: async () => {}, canReplay: () => true,
      current: () => true, pause: () => {}, complete: async () => {},
      acknowledgementFailure: async () => undefined,
    },
  });
  const task = await runtime.submit('scout', 'Test task', { requestId: 'isolated-runtime' });
  await Promise.all([runtime.pump('scout'), runtime.pump('scout')]);
  assert.deepEqual(dispatched, [task.id]);
  const saved = await store.task(task.id);
  const identity = { attemptId: saved.attemptId, executionId: 'worker-1' };
  await runtime.claimRun(task.id, identity);
  await assert.rejects(runtime.claimRun(task.id, { ...identity, executionId: 'worker-2' }), /claimed/);
  await runtime.authorizeRun(task.id, identity);
  authorized = false;
  await assert.rejects(runtime.authorizeRun(task.id, identity), /revoked/);
  // Revocation and shutdown may still pause work, without obtaining execution access.
  await runtime.pause('scout');
  authorized = true;
  await assert.rejects(runtime.authorizeRun(task.id, identity), /no longer owns/);
  assert.equal((await store.task(task.id)).status, 'interrupted');
  closing = true;
  await assert.rejects(runtime.submit('scout', 'Too late'), /stopping/);
  await runtime.drain('scout');
  assert.deepEqual(dispatched, [task.id]);
});
