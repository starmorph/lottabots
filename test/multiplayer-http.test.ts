import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { Authorization } from '../shared/contracts/entities.ts';
import type {
  MultiplayerBot,
  MultiplayerBotSettings,
  MultiplayerInvitation,
  MultiplayerState,
  MultiplayerThread,
} from '../shared/contracts/multiplayer.ts';
import { DEFAULT_MULTIPLAYER_POLICY } from '../shared/contracts/multiplayer.ts';
import { handleMultiplayer, type MultiplayerHttpService } from '../src/http/multiplayer.ts';
import { MultiplayerError } from '../src/multiplayer/policy.ts';

const scope: Authorization = {
  userId: 'viewer',
  workspaceId: 'viewer-workspace',
  authorizationVersion: 4,
};
const bot: MultiplayerBot = {
  id: 'bot',
  name: 'Bot',
  owner: { id: 'owner', label: 'Owner' },
  company: { id: 'company', name: 'Company' },
  visibility: 'company',
  access: 'chat',
  description: '',
  policyRevision: 1,
  joined: true,
  ownerCanView: true,
  acceptsBotRequests: true,
};
const thread: MultiplayerThread = {
  id: 'thread',
  bot,
  title: 'Thread',
  requester: { id: scope.userId, label: 'Viewer' },
  participants: [],
  status: 'open',
  createdAt: 1,
  updatedAt: 1,
  expiresAt: 2,
  lastMessage: '',
  ownerCanView: true,
  canApprove: false,
  canSend: true,
  canCancel: true,
  canManageParticipants: false,
  archived: false,
  messages: [],
  artifacts: [],
  tasks: [],
};
const settings: MultiplayerBotSettings = {
  bot,
  policy: { ...DEFAULT_MULTIPLAYER_POLICY },
  members: [],
  invitations: [],
};
const invitation: MultiplayerInvitation = {
  id: 'invitation',
  bot,
  invitee: thread.requester,
  invitedBy: bot.owner,
  access: 'chat',
  status: 'pending',
  createdAt: 1,
  expiresAt: 2,
};
const state: MultiplayerState = {
  enabled: true,
  company: bot.company,
  currentUser: thread.requester,
  ownedBots: [],
  joinedBots: [bot],
  invitations: [],
  threads: [thread],
};
function fixture() {
  const calls: { operation: string; args: unknown[] }[] = [];
  const record = (operation: string, ...args: unknown[]) => {
    calls.push({ operation, args });
  };
  const service: MultiplayerHttpService = {
    state: async (...args) => {
      record('state', ...args);
      return state;
    },
    directory: async (...args) => {
      record('directory', ...args);
      return { bots: [bot] };
    },
    people: async (...args) => {
      record('people', ...args);
      return { people: [thread.requester] };
    },
    settings: async (...args) => {
      record('settings', ...args);
      return settings;
    },
    policy: async (...args) => {
      record('policy', ...args);
      return settings;
    },
    invite: async (...args) => {
      record('invite', ...args);
      return invitation;
    },
    respond: async (...args) => {
      record('respond', ...args);
      return invitation;
    },
    revokeInvitation: async (...args) => {
      record('revokeInvitation', ...args);
      return { ok: true };
    },
    revoke: async (...args) => {
      record('revoke', ...args);
      return { ok: true };
    },
    join: async (...args) => {
      record('join', ...args);
      return bot;
    },
    createThread: async (...args) => {
      record('createThread', ...args);
      return thread;
    },
    thread: async (...args) => {
      record('thread', ...args);
      return thread;
    },
    message: async (...args) => {
      record('message', ...args);
      return thread;
    },
    review: async (...args) => {
      record('review', ...args);
      return thread;
    },
    cancel: async (...args) => {
      record('cancel', ...args);
      return thread;
    },
    setArchived: async (...args) => {
      record('setArchived', ...args);
      return { ...thread, archived: true };
    },
    participant: async (...args) => {
      record('participant', ...args);
      return thread;
    },
    upload: async (...args) => {
      record('upload', ...args);
      return {
        id: 'file',
        name: 'file.txt',
        mime: 'text/plain',
        size: 5,
        url: '/api/multiplayer/threads/thread/artifacts/file',
      };
    },
    artifact: async (...args) => {
      record('artifact', ...args);
      return {
        id: 'file',
        name: 'report"\r\nInjected: secret.txt',
        mime: 'text/plain\r\nInjected: secret',
        bytes: 5,
        sha256: 'hash',
        createdAt: 1,
        botId: 'internal',
        taskId: null,
        description: '',
        content: Buffer.from('hello'),
      };
    },
  };
  return { service, calls };
}
async function listen(service: MultiplayerHttpService): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    void handleMultiplayer(
      service,
      scope,
      req,
      res,
      new URL(req.url ?? '/', 'http://localhost').pathname,
    ).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  return { server, url: `http://127.0.0.1:${address.port}` };
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('multiplayer HTTP routes forward authenticated scope and exact mutation identities', async (t) => {
  const { service, calls } = fixture(),
    { server, url } = await listen(service);
  t.after(() => close(server));
  const routes: {
    path: string;
    operation: string;
    method?: string;
    body?: unknown;
    status?: number;
  }[] = [
    { path: '/api/multiplayer', operation: 'state' },
    { path: '/api/multiplayer/directory?query=Design%20help', operation: 'directory' },
    { path: '/api/multiplayer/directory?ownerId=alice', operation: 'directory' },
    { path: '/api/multiplayer/people?query=Alice', operation: 'people' },
    { path: '/api/multiplayer/bots/bot', operation: 'settings' },
    {
      path: '/api/multiplayer/bots/bot/policy',
      operation: 'policy',
      body: { expectedRevision: 1, policy: DEFAULT_MULTIPLAYER_POLICY },
    },
    {
      path: '/api/multiplayer/bots/bot/invitations',
      operation: 'invite',
      body: { userId: 'alice', access: 'request', requestId: 'same-invite' },
      status: 201,
    },
    {
      path: '/api/multiplayer/invitations/invitation/respond',
      operation: 'respond',
      body: { action: 'accept' },
    },
    {
      path: '/api/multiplayer/invitations/invitation/revoke',
      operation: 'revokeInvitation',
      body: {},
    },
    { path: '/api/multiplayer/bots/bot/members/alice/revoke', operation: 'revoke', body: {} },
    { path: '/api/multiplayer/bots/bot/join', operation: 'join', body: {} },
    { path: '/api/multiplayer/bots/bot/leave', operation: 'revoke', body: {} },
    {
      path: '/api/multiplayer/bots/bot/threads',
      operation: 'createThread',
      body: {
        requestId: 'same-thread',
        prompt: 'Only this message',
        artifactIds: ['chosen-file'],
        sourceBotId: 'source',
      },
      status: 201,
    },
    { path: '/api/multiplayer/threads/thread', operation: 'thread' },
    {
      path: '/api/multiplayer/threads/thread/messages',
      operation: 'message',
      body: { requestId: 'same-message', prompt: 'Hello', artifactIds: [] },
    },
    {
      path: '/api/multiplayer/threads/thread/review',
      operation: 'review',
      body: { requestId: 'same-review', action: 'send' },
    },
    {
      path: '/api/multiplayer/threads/thread/cancel',
      operation: 'cancel',
      body: { requestId: 'same-cancel' },
    },
    {
      path: '/api/multiplayer/threads/thread/archive',
      operation: 'setArchived',
      body: { archived: true },
    },
    {
      path: '/api/multiplayer/threads/thread/participants',
      operation: 'participant',
      body: { userId: 'alice' },
    },
    {
      path: '/api/multiplayer/threads/thread/participants/alice/remove',
      operation: 'participant',
      body: {},
    },
    {
      path: '/api/multiplayer/threads/thread/artifacts',
      operation: 'upload',
      body: { requestId: 'same-upload', name: 'file.txt', mime: 'text/plain', base64: 'aGVsbG8=' },
      status: 201,
    },
  ];
  for (const route of routes) {
    const response = await fetch(url + route.path, {
      method: route.body === undefined ? 'GET' : 'POST',
      ...(route.body === undefined ? {} : { body: JSON.stringify(route.body) }),
    });
    assert.equal(response.status, route.status ?? 200, route.path);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(calls.at(-1)?.operation, route.operation);
    assert.deepEqual(calls.at(-1)?.args[0], scope);
    if (
      [
        'policy',
        'invite',
        'createThread',
        'message',
        'review',
        'cancel',
        'setArchived',
        'upload',
      ].includes(route.operation)
    )
      assert.deepEqual(calls.at(-1)?.args[2], route.body);
  }
  assert.deepEqual(calls.find((call) => call.operation === 'directory')?.args, [
    scope,
    'Design help',
  ]);
  assert.deepEqual(calls.find((call) => call.operation === 'directory' && call.args[2] === 'alice')?.args, [scope, '', 'alice']);
  assert.equal((await fetch(`${url}/api/multiplayer/directory?ownerId=%00`)).status, 422);
  assert.deepEqual(
    calls.find((call) => call.operation === 'revoke' && call.args[3] === true)?.args,
    [scope, 'bot', 'viewer', true],
  );
  assert.deepEqual(
    calls.find((call) => call.operation === 'participant' && call.args[3] === true)?.args,
    [scope, 'thread', 'alice', true],
  );
});
test('mutation methods and malformed payloads are rejected before calling the service', async (t) => {
  const { service, calls } = fixture(),
    { server, url } = await listen(service);
  t.after(() => close(server));
  for (const path of [
    '/bots/bot/policy',
    '/invitations/invitation/revoke',
    '/threads/thread/participants/alice/remove',
    '/threads/thread/archive',
  ]) {
    const response = await fetch(`${url}/api/multiplayer${path}`);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  }
  for (const body of ['{', '[]', 'null', '"string"']) {
    const response = await fetch(`${url}/api/multiplayer/bots/bot/threads`, {
      method: 'POST',
      body,
    });
    assert.equal(response.status, 422);
  }
  assert.equal((await fetch(`${url}/api/multiplayer/bots/%00`)).status, 422);
  assert.equal(
    (
      await fetch(`${url}/api/multiplayer/bots/bot/threads`, {
        method: 'POST',
        body: JSON.stringify({ prompt: 'x'.repeat(6_000_000) }),
      })
    ).status,
    413,
  );
  assert.equal(calls.length, 0);
});
test('thread artifacts use authorized scope, download-only disposition and sanitized headers', async (t) => {
  const { service, calls } = fixture(),
    { server, url } = await listen(service);
  t.after(() => close(server));
  const response = await fetch(`${url}/api/multiplayer/threads/thread/artifacts/file`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'hello');
  assert.deepEqual(calls[0], { operation: 'artifact', args: [scope, 'thread', 'file'] });
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename=/);
  assert.equal(response.headers.get('injected'), null);
  assert.match(response.headers.get('content-security-policy') ?? '', /sandbox/);
});
test('typed authorization errors preserve their status, unknown errors never expose private data', async (t) => {
  const { service } = fixture();
  service.thread = async () => {
    throw new MultiplayerError('Not available.', 404, 'multiplayer_unavailable');
  };
  const { server, url } = await listen(service);
  t.after(() => close(server));
  const forbidden = await fetch(`${url}/api/multiplayer/threads/thread`);
  assert.equal(forbidden.status, 404);
  service.thread = async () => {
    throw new Error('private report and database credential');
  };
  const failed = await fetch(`${url}/api/multiplayer/threads/thread`);
  assert.equal(failed.status, 500);
  assert.doesNotMatch(await failed.text(), /private report|credential/);
});
