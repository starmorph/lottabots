import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { relay } from '../src/worker-relay.ts';
import { executeBotTask } from '../src/task-worker.ts';
import { record } from '../shared/contracts/validation.ts';

const env = { RELAY_URL: 'https://relay.example', BRIDGE_SECRET: 'fixture-secret' };
test('a transient readiness-read 503 does not make a confirmed computer start uncertain', async () => {
  const taskId = randomUUID();
  let starts = 0, turns = 0, failedReads = 0, revision = 0, screenshots = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const op = new URL(String(url)).pathname.split('/').at(-1);
    const input = record(JSON.parse(String(init?.body)));
    if (op === 'context') {
      if (starts && failedReads++ === 0) return Response.json({ error: 'temporarily unavailable' }, { status: 503 });
      return Response.json({ mode: 'agent', epoch: 0, stopped: false, enabledTools: ['computer'], desktop: starts ? { status: 'ready', stopped: false } : null });
    }
    if (op === 'computer') { starts++; return Response.json({ status: 'starting' }); }
    if (op === 'recovery') {
      if (input.phase === 'load') return Response.json({ revision });
      if (input.phase === 'checkpoint') return Response.json({ revision: ++revision });
      if (input.phase === 'begin') return Response.json({ completed: false });
    }
    if (op === 'action') { screenshots++; return Response.json({ jpeg: '/9j/2Q==' }); }
    return Response.json({ ok: true });
  };
  const result = await executeBotTask({ taskId, attemptId: 'attempt', durable: true,
    modelIdentity: { provider: 'openai', model: 'gpt-6.1-sol' },
    request: (op, input) => relay(`tasks/${taskId}`, op, input, undefined, { env, request: fetch }),
    modelRequest: async () => turns++ === 0
      ? { content: [{ type: 'tool_use', name: 'start_computer', id: 'start', input: { reason: 'Inspect a repository' } }], stop_reason: 'tool_use' }
      : { content: [{ type: 'text', text: 'Computer ready.' }], stop_reason: 'end_turn' },
  });
  assert.equal(result.text, 'Computer ready.');
  assert.equal(starts, 1);
  assert.equal(turns, 2);
  assert.equal(screenshots, 1);
});

test('relay does not retry mutations or rejected authorization', async () => {
  for (const op of ['computer', 'workspace', 'action', 'tool', 'recovery', 'claim', 'finish', 'event']) {
    let calls = 0;
    await assert.rejects(relay(`tasks/${randomUUID()}`, op, {}, undefined, { env, request: async () => { calls++; return Response.json({ error: 'unavailable' }, { status: 503 }); } }));
    assert.equal(calls, 1, op);
  }
  for (const status of [400, 401, 403, 409]) {
    let calls = 0;
    await assert.rejects(relay(`tasks/${randomUUID()}`, 'context', {}, undefined, { env, request: async () => { calls++; return Response.json({ error: 'denied' }, { status }); } }));
    assert.equal(calls, 1, String(status));
  }
});

test('status-read retries are bounded and stop immediately if authorization changes', async () => {
  let calls = 0;
  await assert.rejects(relay(`tasks/${randomUUID()}`, 'context', {}, undefined, { env, request: async () => { calls++; return Response.json({ error: 'unavailable' }, { status: 503 }); } }));
  assert.equal(calls, 4);
  calls = 0;
  await assert.rejects(relay(`tasks/${randomUUID()}`, 'context', {}, undefined, { env, request: async () => { calls++; return Response.json({ error: 'denied' }, { status: calls === 1 ? 503 : 403 }); } }));
  assert.equal(calls, 2);
});

test('lost read connections may recover while lost mutation responses are never retried', async () => {
  let calls = 0;
  assert.deepEqual(await relay(`tasks/${randomUUID()}`, 'context', {}, undefined, { env, request: async () => { if (++calls === 1) throw new TypeError('connection lost'); return Response.json({ ready: true }); } }), { ready: true });
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(relay(`tasks/${randomUUID()}`, 'computer', {}, undefined, { env, request: async () => { calls++; throw new TypeError('connection lost'); } }));
  assert.equal(calls, 1);
});
