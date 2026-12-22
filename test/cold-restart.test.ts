import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { testStore } from './helpers/model-database.ts';
import { record } from '../shared/contracts/validation.ts';

test('forced process replacement blocks unknown effects, reconciles sandboxes, and rejects old workers', { timeout: 15000 }, async t => {
  const store = await testStore(t);
  const [{ schema }] = await store.query<{ schema: string }>('SELECT current_schema() AS schema');
  await store.close();
  const children: ChildProcess[] = [];
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    }));
  });
  async function start(create: boolean) {
    const child = fork(new URL('./helpers/cold-runtime.ts', import.meta.url), [], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { PATH: process.env.PATH, TEST_DATABASE_URL: process.env.TEST_DATABASE_URL, TEST_SCHEMA: schema, TEST_CREATE_TASK: String(create) },
    });
    children.push(child);
    const ready = await Promise.race([
      once(child, 'message').then(([value]: unknown[]) => record(value)),
      once(child, 'exit').then((): never => { throw new Error('Fixture runtime exited before readiness'); }),
    ]);
    return { child, ready };
  }
  const old = await start(true);
  const gone = once(old.child, 'exit'); old.child.kill('SIGKILL'); await gone;
  const next = await start(false);
  assert.deepEqual(next.ready.cleaned, ['sandbox-crash-fixture']);
  const state = record(next.ready.state);
  assert.ok(Array.isArray(state.bots));
  const scout = record(state.bots.find((bot: unknown) => record(bot).id === 'scout'));
  assert.equal(scout.paused, true);assert.ok(Array.isArray(scout.tasks));
  const task = record(scout.tasks.find((entry: unknown) => record(entry).id === old.ready.taskId));
  assert.equal(task.status, 'interrupted');
  const recovery = record(task.recovery);
  assert.equal(recovery.canResume, false);assert.equal(recovery.pending, true);
  assert.equal(record(recovery.decision).state, 'blocked');
  const response = await fetch(`http://127.0.0.1:${String(next.ready.port)}/internal/tasks/${String(old.ready.taskId)}/claim`, {
    method: 'POST', headers: { Authorization: `Bearer ${'fixture-bridge-secret'.repeat(3)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(old.ready.identity),
  });
  assert.notEqual(response.status, 200);
  const stopped = once(next.child, 'exit');next.child.kill('SIGTERM');
  const [code] = await stopped;assert.equal(code, 0);
});
