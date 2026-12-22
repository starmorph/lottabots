import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { testStore, testTenancy } from './helpers/model-database.ts';
import { Lab } from '../src/lab.ts';
import { pendingWorkspaceWork } from '../src/runtime/workspace-jobs.ts';

test('maintenance looks up work only in the current tenant, including late receipts', async (t) => {
  const { A, B, a } = await testTenancy(t);
  const idle = { scheduler: false, notifications: false, reminders: false };
  assert.deepEqual(await pendingWorkspaceWork(A), idle);
  const [bot] = await A.bots();
  const task = await A.createTask(bot.id, 'hello', { requestId: 'maintenance', authorization: a });
  assert.equal((await pendingWorkspaceWork(A)).scheduler, true);
  assert.deepEqual(await pendingWorkspaceWork(B), idle);
  await A.saveTask({ ...task, status: 'interrupted' });
  assert.equal((await pendingWorkspaceWork(A)).scheduler, false);
  await A.query(
    `INSERT INTO result_outbox(id,task_id,identity,token_hash,payload,digest)
    VALUES ($1,$2,'{}',$3,'{}',$3)`,
    [randomUUID(), task.id, 'a'.repeat(64)],
  );
  assert.equal((await pendingWorkspaceWork(A)).scheduler, true);
  await A.query('UPDATE result_outbox SET delivered_at=now()');
  assert.equal((await pendingWorkspaceWork(A)).scheduler, false);
  await A.query(
    `INSERT INTO recovery_payloads(id,task_id,identity,token_hash,payload,digest,payload_bytes,payload_phase)
    VALUES ($1,$2,'{}',$3,'{}',$3,2,'checkpoint')`,
    [randomUUID(), task.id, 'b'.repeat(64)],
  );
  assert.equal((await pendingWorkspaceWork(A)).scheduler, true);
  assert.deepEqual(await pendingWorkspaceWork(B), idle);
});

test('an idle scheduler skips all bots and dispatch reads exclude unrelated and finished history', async (t) => {
  const store = await testStore(t);
  const lab = await Lab.open(
    store,
    { agentConfigured: true, publicUrl: 'http://localhost', port: 0, bridgeSecret: 'b'.repeat(40), seconds: 600 },
    { dispatch: async () => 'job', terminate: async () => {} },
  );
  t.after(() => lab.close());
  const calls: string[] = [];
  t.mock.method(lab, 'pump', async (id: string) => {
    calls.push(id);
  });
  await lab.tick();
  assert.deepEqual(calls, []);
  const old = await lab.submit('maker', 'old');
  await store.saveTask({ ...old, status: 'completed' });
  const running = await lab.submit('maker', 'live');
  await store.saveTask({ ...running, status: 'running', startedAt: Date.now() });
  const queued = await lab.submit('scout', 'next');
  await lab.tick();
  assert.deepEqual(calls, ['scout']);
  assert.deepEqual(
    (await store.dispatchTasks('scout')).map((t) => t.id),
    [running.id, queued.id],
  );
  assert.deepEqual(
    (await store.dispatchTasks('reviewer')).map((t) => t.id),
    [running.id],
  );
});
