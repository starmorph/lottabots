import { WorkspaceChanges } from '../src/storage/live-changes.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createBotProgressStreams } from '../src/http/bot-progress.ts';
import type { BotProgress } from '../shared/contracts/bot-progress.ts';
import type { OperatorSession } from '../src/runtime-types.ts';

const session: OperatorSession = { id: 'session', expiresAt: Date.now() + 60_000 };
const snapshot = (text = 'hello'): BotProgress => ({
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
        state: 'streaming',
        updatedAt: text.length,
      },
    },
  ],
});
async function fixture(deps: Omit<Parameters<typeof createBotProgressStreams>[0], 'changes'>) {
  const changes = new WorkspaceChanges();
  const streams = createBotProgressStreams({ changes, ...deps });
  const server = createServer((request, response) => {
    void streams.serve(request, response, 'bot', session).catch(() => {
      response.writeHead(503);
      response.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener');
  return {
    streams,
    changes,
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      streams.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const next = await reader.read();
  assert.equal(next.done, false);
  return new TextDecoder().decode(next.value);
}

test('progress stream flushes persisted changes promptly and closes on logout', async () => {
  let current = snapshot();
  let reads = 0;
  const app = await fixture({
    read: async () => {
      reads++;
      return current;
    },
    authorize: async () => true,
  });
  try {
    const response = await fetch(app.url);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    assert.match(response.headers.get('cache-control') ?? '', /no-transform/);
    const reader = response.body!.getReader();
    assert.match(await frame(reader), /hello/);
    assert.equal(response.headers.get('x-workspace-events'), '1');
    await new Promise((resolve) => setTimeout(resolve, 175));
    assert.equal(reads, 1);
    current = snapshot('hello world');
    for (let i = 0; i < 100; i++) app.changes.publish('progress');
    assert.match(await frame(reader), /hello world/);
    assert.equal(reads, 2);
    app.streams.endSession(session.id);
    assert.equal((await reader.read()).done, true);
    const stoppedAt = reads;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(reads, stoppedAt);
  } finally {
    await app.close();
  }
});

test('revoked authorization cannot deliver a newer private snapshot', async () => {
  let authorized = true;
  let current = snapshot();
  const app = await fixture({ read: async () => current, authorize: async () => authorized });
  try {
    const response = await fetch(app.url);
    const reader = response.body!.getReader();
    await frame(reader);
    authorized = false;
    current = snapshot('private after revocation');
    app.changes.publish('progress');
    const invalid = await frame(reader);
    assert.match(invalid, /session-invalid/);
    assert.doesNotMatch(invalid, /private after revocation/);
    assert.equal((await reader.read()).done, true);
  } finally {
    await app.close();
  }
});

test('simultaneous initial reads cannot exceed the session subscription cap', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;
  let allStarted: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    allStarted = resolve;
  });
  const app = await fixture({
    read: async () => {
      if (++started === 6) allStarted();
      await gate;
      return snapshot();
    },
    authorize: async () => true,
  });
  try {
    const requests = Array.from({ length: 6 }, () => fetch(app.url));
    await ready;
    release();
    const responses = await Promise.all(requests);
    assert.equal(responses.filter((response) => response.status === 200).length, 4);
    assert.equal(responses.filter((response) => response.status === 429).length, 2);
    await Promise.all(responses.map((response) => response.body?.cancel()));
  } finally {
    release();
    await app.close();
  }
});

test('shutdown during an initial read cannot admit a new stream', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let began: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    began = resolve;
  });
  const app = await fixture({
    read: async () => {
      began();
      await gate;
      return snapshot();
    },
    authorize: async () => true,
  });
  try {
    const pending = fetch(app.url);
    await ready;
    app.streams.close();
    release();
    assert.equal((await pending).status, 503);
  } finally {
    release();
    await app.close();
  }
});

test('a backpressured response stops polling until its pending frame drains', async (t) => {
  const { IncomingMessage, ServerResponse } = await import('node:http');
  const { Socket } = await import('node:net');
  const request = new IncomingMessage(new Socket());
  const response = new ServerResponse(request);
  t.mock.method(response, 'flushHeaders', () => {});
  let writes = 0,
    reads = 0;
  t.mock.method(response, 'write', () => {
    writes++;
    return false;
  });
  const changes = new WorkspaceChanges();
  const streams = createBotProgressStreams({
    read: async () => {
      reads++;
      return snapshot(String(reads));
    },
    authorize: async () => true,
    changes,
  });
  const serving = streams.serve(request, response, 'bot', session);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  changes.publish('progress');
  response.emit('drain');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reads, 2);
  assert.equal(writes, 2);
  streams.close();
  await serving;
  assert.equal(reads, 2);
});

test(
  'each changes frame uses fresh company access after any progress backpressure',
  { timeout: 5000 },
  async (t) => {
    const { IncomingMessage, ServerResponse } = await import('node:http');
    const { Socket } = await import('node:net');
    const request = new IncomingMessage(new Socket());
    const response = new ServerResponse(request);
    t.mock.method(response, 'flushHeaders', () => {});
    const changes = new WorkspaceChanges();
    let current = snapshot(),
      companyId = 'first';
    const frames: string[] = [];
    const paused = Promise.withResolvers<void>(),
      received = Promise.withResolvers<void>();
    t.mock.method(response, 'write', (frame: string) => {
      frames.push(frame);
      if (frame.includes('second snapshot')) {
        paused.resolve();
        return false;
      }
      if (frame.includes('event: changes')) received.resolve();
      return true;
    });
    const streams = createBotProgressStreams({
      changes,
      read: async () => current,
      authorize: async (_req, _session, includeCompany) => (includeCompany ? { companyId } : true),
    });
    const serve = streams.serve(request, response, 'bot', session);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      current = snapshot('second snapshot');
      changes.publish('progress');
      changes.publish({
        companyId: 'first',
        update: { kind: 'conversation', id: 'previous-company' },
      });
      changes.publish({ companyId: 'second', update: { kind: 'conversation', id: 'new-company' } });
      await paused.promise;
      companyId = 'second';
      response.emit('drain');
      await received.promise;
      assert.equal(frames.length, 3);
      assert.match(frames[2], /new-company/);
      assert.doesNotMatch(frames[2], /previous-company/);
    } finally {
      streams.close();
      await serve;
    }
  },
);
