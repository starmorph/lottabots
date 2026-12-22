import test from 'node:test';
import assert from 'node:assert/strict';
import { fileWorker } from '../src/files/worker-client.ts';

const document = { kind: 'create' as const, format: 'docx', title: 'Capacity test', paragraphs: ['Small test document.'] };
function gate() {
  let release = () => {};
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { pending, release };
}

test('document processing has two active slots and eight queued slots across callers', async () => {
  const held = gate();
  // A slow worker can reauthorize every second without starting a new job.
  const started = new Set<number>();
  const jobs = Array.from({ length: 10 }, (_, index) => fileWorker(document, {
    authorize: async () => {
      started.add(index);
      await held.pending;
    },
  }));
  try {
    assert.equal(started.size, 2);
    await assert.rejects(fileWorker(document), /processing is busy/);
    assert.equal(started.size, 2);
  } finally { held.release(); }
  const results = await Promise.all(jobs);
  assert.equal(results.length, 10);
  assert.equal(started.size, 10);
  assert.match((await fileWorker(document)).preview, /Small test document/);
});

test('per-task and per-tenant admission leave capacity for another tenant', async () => {
  const held = gate();
  const options = (tenantId: string, taskId: string) => ({ scope: { tenantId, taskId }, authorize: () => held.pending });
  const jobs = [fileWorker(document, options('tenant-a', 'task-a')), fileWorker(document, options('tenant-a', 'task-a'))];
  try {
    await assert.rejects(fileWorker(document, options('tenant-a', 'task-a')), /processing is busy/);
    jobs.push(fileWorker(document, options('tenant-a', 'task-b')), fileWorker(document, options('tenant-a', 'task-b')));
    await assert.rejects(fileWorker(document, options('tenant-a', 'task-c')), /processing is busy/);
    jobs.push(fileWorker(document, options('tenant-b', 'task-a')));
  } finally { held.release(); }
  assert.equal((await Promise.all(jobs)).length, 5);
});

test('queued work rechecks authorization before starting and failed workers release admission', async () => {
  const held = gate();
  const occupying = [fileWorker(document, { authorize: () => held.pending }), fileWorker(document, { authorize: () => held.pending })];
  let allowed = true, checked = false;
  const queued = fileWorker(document, { authorize: async () => { checked = true; if (!allowed) throw new Error('revoked'); } });
  const denied = assert.rejects(queued, /processing failed/);
  assert.equal(checked, false);
  allowed = false; held.release();
  await Promise.all([...occupying, denied]);
  assert.equal(checked, true);
  const scope = { tenantId: 'tenant', taskId: 'task' };
  for (let attempt = 0; attempt < 4; attempt++)
    await assert.rejects(fileWorker({ kind: 'read', bytes: new Uint8Array([1, 2, 3]) }, { scope }), /Unable to process/);
  assert.match((await fileWorker(document, { scope })).preview, /Small test document/);
});
