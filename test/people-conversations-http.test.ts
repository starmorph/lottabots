import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  handlePeopleConversations,
  type PeopleConversationHttpService,
} from '../src/http/people-conversations.ts';
import { MultiplayerError } from '../src/multiplayer/policy.ts';

test('conversation routes validate methods, identifiers and hide internal errors', async (t) => {
  const calls: unknown[][] = [];
  const record =
    (name: string, result: unknown = { ok: name }) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args.slice(1)]);
      if (args[1] === 'boom') throw new Error('SELECT secret FROM table');
      if (args[1] === 'gone') throw new MultiplayerError('Not here', 404, 'multiplayer_unavailable');
      return result;
    };
  const service = {
    list: record('list'),
    create: record('create'),
    conversation: record('conversation'),
    message: record('message'),
    read: record('read'),
    typing: record('typing'),
    candidates: record('candidates'),
    addBot: record('addBot'),
    removeBot: record('removeBot'),
  } as unknown as PeopleConversationHttpService;
  const scope = { userId: 'u', workspaceId: 'w', authorizationVersion: 1 };
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    void handlePeopleConversations(service, scope, req, res, path).then((handled) => {
      if (!handled) res.writeHead(418).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, init?: RequestInit) => fetch(base + path, init);
  const post = (path: string, body: unknown) =>
    call(path, { method: 'POST', body: JSON.stringify(body) });

  assert.equal((await call('/api/multiplayer/conversations')).status, 200);
  assert.equal((await post('/api/multiplayer/conversations', { memberIds: ['b'] })).status, 201);
  assert.equal((await call('/api/multiplayer/conversations/c1')).status, 200);
  assert.equal((await post('/api/multiplayer/conversations/c1/messages', { content: 'x' })).status, 200);
  assert.equal((await post('/api/multiplayer/conversations/c1/read', {})).status, 200);
  assert.equal((await post('/api/multiplayer/conversations/c1/read', { readThroughId: 'm1' })).status, 200);
  assert.deepEqual(calls.at(-1), ['read', 'c1', { readThroughId: 'm1' }]);
  assert.equal((await post('/api/multiplayer/conversations/c1/typing', { active: true })).status, 200);
  assert.deepEqual(calls.at(-1), ['typing', 'c1', { active: true }]);
  assert.equal((await call('/api/multiplayer/conversations/c1/typing')).status, 405);
  assert.equal((await call('/api/multiplayer/conversations/c1/bots')).status, 200);
  assert.equal((await post('/api/multiplayer/conversations/c1/bots', { botId: 'b' })).status, 200);
  assert.equal((await post('/api/multiplayer/conversations/c1/bots/atlas/remove', {})).status, 200);
  assert.deepEqual(calls.at(-1), ['removeBot', 'c1', 'atlas']);
  assert.equal((await call('/api/multiplayer/conversations', { method: 'DELETE' })).status, 405);
  assert.equal((await post('/api/multiplayer/conversations/c1', {})).status, 405);
  assert.equal((await call('/api/multiplayer/conversations/c1/messages')).status, 405);
  assert.equal((await call('/api/multiplayer/conversations/bad%20id')).status, 422);
  assert.equal((await post('/api/multiplayer/conversations/c1/messages', [])).status, 422);
  assert.equal((await call('/api/multiplayer/conversations/c1/nope')).status, 404);
  assert.equal((await call('/api/multiplayer/conversations/gone')).status, 404);
  const failed = await call('/api/multiplayer/conversations/boom');
  assert.equal(failed.status, 500);
  assert.doesNotMatch(await failed.text(), /secret/);
  assert.equal((await call('/api/multiplayer/threads')).status, 418, 'other routes fall through');
});
