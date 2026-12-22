import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { startMaintenanceJobs } from '../src/runtime/maintenance-jobs.ts';

test('a busy job cannot delay another, overlap itself, or admit work after shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let ready = false,
    slow = 0,
    fast = 0;
  const gate = Promise.withResolvers<void>();
  const stop = startMaintenanceJobs(() => ready, {
    slow: async () => {
      slow++;
      await gate.promise;
    },
    fast: () => {
      fast++;
    },
  });
  const tick = async () => {
    t.mock.timers.tick(1000);
    await setImmediate();
  };
  await tick();
  assert.deepEqual([fast, slow], [0, 0]);
  ready = true;
  await tick();
  await tick();
  assert.deepEqual([fast, slow], [2, 1]);
  let done = false;
  const drain = stop().then(() => {
    done = true;
  });
  await tick();
  assert.equal(done, false);
  gate.resolve();
  await drain;
  await tick();
  assert.deepEqual([fast, slow], [2, 1]);
});

test('failed jobs expose only their fixed label and resume on the next interval', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logs.push(args);
  });
  let calls = 0;
  const stop = startMaintenanceJobs(() => true, {
    cleanup: () => {
      if (++calls === 1) throw new Error('private data');
    },
  });
  t.mock.timers.tick(1000);
  await setImmediate();
  t.mock.timers.tick(1000);
  await setImmediate();
  await stop();
  assert.deepEqual(logs, [['cleanup failed']]);
  assert.equal(calls, 2);
});
