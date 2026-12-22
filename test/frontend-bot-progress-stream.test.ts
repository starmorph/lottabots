import test from 'node:test';
import assert from 'node:assert/strict';
import { readBotProgressStream, retainBotProgress } from '../web/lib/bot-progress-stream.ts';
import { BOT_PROGRESS_MAX_BYTES, type BotProgress } from '../shared/contracts/bot-progress.ts';

const snapshot = (text = 'Hello 🌍'): BotProgress => ({
  version: 1,
  botId: 'bot',
  tasks: [
    {
      id: 'task',
      status: 'running',
      resumeCount: 0,
      partialReply: {
        id: 'reply-task-0',
        text,
        turn: 0,
        modelAttempt: 0,
        state: 'streaming',
        updatedAt: 1,
      },
    },
  ],
});
const frame = (value: BotProgress) => `event: progress\ndata: ${JSON.stringify(value)}\n\n`;
function response(chunks: Uint8Array[]) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
function callbacks() {
  const received: BotProgress[] = [];
  let refreshed = 0,
    unauthorized = 0;
  return {
    received,
    get refreshed() {
      return refreshed;
    },
    get unauthorized() {
      return unauthorized;
    },
    options: {
      signal: new AbortController().signal,
      assertActive() {},
      onProgress(value: BotProgress) {
        received.push(value);
      },
      onRefresh() {
        refreshed++;
      },
      onUnauthorized() {
        unauthorized++;
      },
    },
  };
}

test('stream delivers complete UTF-8 snapshots across byte boundaries and multiple frames', async () => {
  const bytes = new TextEncoder().encode(frame(snapshot()) + frame(snapshot('Hello 🌍 again')));
  const result = callbacks();
  await readBotProgressStream(
    response(Array.from(bytes, (byte) => Uint8Array.of(byte))),
    result.options,
  );
  assert.deepEqual(result.received, [snapshot(), snapshot('Hello 🌍 again')]);
  const joined = callbacks();
  await readBotProgressStream(response([bytes]), joined.options);
  assert.deepEqual(joined.received, result.received);
});

test('stream rejects oversized, invalid and incomplete frames', async () => {
  for (const raw of [
    'data: ' + 'a'.repeat(BOT_PROGRESS_MAX_BYTES),
    'event: progress\ndata: {}\n\n',
    frame(snapshot()).slice(0, -1),
  ]) {
    await assert.rejects(
      readBotProgressStream(response([new TextEncoder().encode(raw)]), callbacks().options),
    );
  }
});

test('session invalidation cancels the reader and never publishes following private frames', async () => {
  const result = callbacks();
  await readBotProgressStream(
    response([
      new TextEncoder().encode(
        'event: refresh\ndata: {}\n\nevent: session-invalid\ndata: {}\n\n' + frame(snapshot()),
      ),
    ]),
    result.options,
  );
  assert.equal(result.refreshed, 1);
  assert.equal(result.unauthorized, 1);
  assert.deepEqual(result.received, []);
});

test('disposed scope and aborted request fence late network chunks and cancel the reader', async () => {
  let active = true,
    cancelled = false;
  let enqueue: (chunk: Uint8Array) => void = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      enqueue = (chunk) => controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const result = callbacks();
  const reading = readBotProgressStream(
    new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    {
      ...result.options,
      assertActive() {
        if (!active) throw new Error('Disposed');
      },
    },
  );
  active = false;
  enqueue(new TextEncoder().encode(frame(snapshot())));
  await assert.rejects(reading, /Disposed/);
  assert.equal(cancelled, true);
  assert.deepEqual(result.received, []);

  const abort = new AbortController();
  let abortedReader = false;
  const pending = readBotProgressStream(
    new Response(
      new ReadableStream({
        cancel() {
          abortedReader = true;
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    ),
    { ...callbacks().options, signal: abort.signal },
  );
  abort.abort();
  await assert.rejects(pending);
  assert.equal(abortedReader, true);
});

test('terminal headers preserve the last visible partial but a new resume owns its own reply', () => {
  const initial = snapshot();
  const terminal: BotProgress = {
    ...initial,
    tasks: [{ id: 'task', status: 'completed', resumeCount: 0 }],
  };
  assert.deepEqual(
    retainBotProgress(initial, terminal).tasks[0].partialReply,
    initial.tasks[0].partialReply,
  );
  const resumed = { ...terminal, tasks: [{ id: 'task', status: 'running', resumeCount: 1 }] };
  assert.equal(retainBotProgress(initial, resumed).tasks[0].partialReply, undefined);
});

test('reconnected snapshots cannot regress turn, attempt, timestamp or streamed text', () => {
  const initial = snapshot('Long reply');
  for (const next of [snapshot('Long'), snapshot('other')]) {
    next.tasks[0].partialReply!.updatedAt = 2;
    assert.equal(retainBotProgress(initial, next).tasks[0].partialReply?.text, 'Long reply');
  }
  const retry = snapshot('');
  retry.tasks[0].partialReply!.modelAttempt = 1;
  retry.tasks[0].partialReply!.updatedAt = 3;
  assert.equal(retainBotProgress(initial, retry).tasks[0].partialReply?.text, '');
  assert.equal(retainBotProgress(retry, initial).tasks[0].partialReply?.modelAttempt, 1);
});
