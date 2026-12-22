import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTick } from 'node:timers/promises';
import { modelPresentation } from '../src/sandbox-agent/presentation.ts';
import type { AgentOptions } from '../shared/contracts/model.ts';

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('slow progress delivery never backpressures generation and retains only one latest snapshot', async () => {
  const gate = deferred();
  const writes: { text: string; metadata: Record<string, unknown> | undefined }[] = [];
  let inflight = 0,
    maxInflight = 0;
  const presenter = modelPresentation({
    turn: 2,
    modelAttempt: 1,
    debugEnabled: false,
    event: async (kind, text, metadata) => {
      if (kind !== 'reply') return;
      writes.push({ text, metadata });
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      try {
        if (!text) await gate.promise;
      } finally {
        inflight--;
      }
    },
  });
  for (let i = 0; i < 1000; i++) await presenter.onTextDelta('word ');
  await nextTick();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].text, '');
  const draining = presenter.finish();
  gate.resolve();
  await draining;
  assert.equal(maxInflight, 1);
  assert.deepEqual(
    writes.map((write) => write.text),
    ['', 'word '.repeat(1000)],
  );
  assert.ok(
    writes.every((write) => write.metadata?.turn === 2 && write.metadata.modelAttempt === 1),
  );
});

test('progress text remains bounded and no writes escape after finish', async () => {
  const writes: string[] = [];
  const presenter = modelPresentation({
    turn: 0,
    modelAttempt: 0,
    debugEnabled: false,
    event: async (kind, text) => {
      if (kind === 'reply') writes.push(text);
    },
  });
  presenter.onTextDelta('a'.repeat(50_000));
  await presenter.finish();
  presenter.onTextDelta('late');
  await nextTick();
  assert.equal(writes.at(-1)?.length, 40_000);
  assert.ok(writes.every((text) => text.length <= 40_000));
  assert.ok(!writes.some((text) => text.includes('late')));
});

test('each retry resets only after the previous attempt drains and diagnostics remain host controlled', async () => {
  const gate = deferred();
  const writes: { kind: string; text: string; metadata: Record<string, unknown> | undefined }[] =
    [];
  const event: AgentOptions['event'] = async (kind, text, metadata) => {
    writes.push({ kind, text, metadata });
    if (kind === 'reply' && text === 'first') await gate.promise;
  };
  const first = modelPresentation({ event, turn: 0, modelAttempt: 0, debugEnabled: false });
  first.onTextDelta('first');
  const finishing = first.finish();
  await nextTick();
  gate.resolve();
  await finishing;
  const second = modelPresentation({ event, turn: 0, modelAttempt: 1, debugEnabled: true });
  second.onTextDelta('second');
  await second.onDiagnostic({ phase: 'model', state: 'started', code: 'model_transport' });
  await second.onToolActivity('web_search', 'started');
  await second.finish();
  assert.deepEqual(
    writes
      .filter((write) => write.kind === 'reply')
      .map((write) => [write.text, write.metadata?.modelAttempt]),
    [
      ['', 0],
      ['first', 0],
      ['', 1],
      ['second', 1],
    ],
  );
  const diagnostic = writes.find((write) => write.kind === 'debug');
  assert.equal(diagnostic?.metadata?.operation, 'model:0');
  assert.equal(diagnostic?.metadata?.modelAttempt, 1);
  const thinking = writes.filter((write) => write.metadata?.phase === 'thinking');
  assert.deepEqual(
    thinking.map((write) => write.metadata?.state),
    ['started', 'finished', 'started', 'finished'],
  );
});

test('failed progress delivery is contained and does not reject presentation completion', async () => {
  let writes = 0;
  const presenter = modelPresentation({
    turn: 0,
    modelAttempt: 0,
    debugEnabled: true,
    event: async () => {
      writes++;
      throw new Error('UI delivery unavailable');
    },
  });
  presenter.onTextDelta('provider completed');
  await presenter.onDiagnostic({ phase: 'model', state: 'failed', code: 'model_callback' });
  await presenter.onToolActivity('web_search', 'finished');
  await presenter.finish();
  assert.equal(writes, 5);
});

test('150 ms UI delivery coalesces rapid model deltas without concurrent writes or response loss', async () => {
  let active = 0,
    maxActive = 0;
  const writes: string[] = [];
  const presenter = modelPresentation({
    turn: 0,
    modelAttempt: 0,
    debugEnabled: false,
    event: async (kind, text) => {
      if (kind !== 'reply') return;
      active++;
      maxActive = Math.max(maxActive, active);
      writes.push(text);
      await new Promise((resolve) => setTimeout(resolve, 150));
      active--;
    },
  });
  const before = performance.now();
  for (let i = 0; i < 1000; i++) presenter.onTextDelta('x');
  assert.ok(performance.now() - before < 100, 'generation must not wait on UI delivery');
  await presenter.finish();
  assert.equal(maxActive, 1);
  assert.deepEqual(writes, ['', 'x'.repeat(1000)]);
});
