import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { commandResult, data, json } from '../src/http/primitives.ts';
import {
  acceptsOperatorRequest,
  matchesOperatorSession,
  privateResponseHeaders,
} from '../src/http/request-policy.ts';
import { sessionKey } from '../web/lib/session-scope.ts';

test('workspace and tenant policies require explicit trusted origins for operator mutations', () => {
  const origin = 'https://hub.example';
  for (const path of ['/login', '/api/bots', '/api/auth/app-passwords/123']) {
    const headers = { origin, 'content-type': 'application/json' };
    assert.ok(acceptsOperatorRequest({ method: 'POST', headers }, path, [origin]));
    for (const invalid of [
      { ...headers, origin: undefined },
      { ...headers, origin: '' },
      { ...headers, origin: 'https://other.example' },
      { ...headers, 'content-type': 'text/plain' },
    ])
      assert.equal(
        acceptsOperatorRequest({ method: 'DELETE', headers: invalid }, path, [origin, '']),
        false,
      );
  }
  const headers = {
    'x-render-bots-session': sessionKey({
      user: { id: 'u/a', label: 'Name' },
      workspaceId: 'w',
      authorizationVersion: 4,
    }),
  };
  const session = {
    id: 'session',
    userId: 'u/a',
    workspaceId: 'w',
    authorizationVersion: 4,
    expiresAt: 10,
  };
  assert.ok(matchesOperatorSession(headers, session));
  assert.equal(matchesOperatorSession(headers, { ...session, authorizationVersion: 5 }), false);
});

test('malformed operator or worker input cannot echo the request in a response or diagnostic', async (t) => {
  const server = createServer(async (req, res) => {
    privateResponseHeaders(res);
    try {
      await data(req);
      json(res, 200, {});
    } catch (error) {
      json(res, 400, { error: error instanceof Error ? error.message : 'unexpected' });
    }
  });
  t.after(() => {
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  for (const body of ['{"value":SECRET}', new Uint8Array([34, 255, 34])]) {
    const response: Response = await fetch(`http://127.0.0.1:${address.port}/api/bots`, {
      method: 'POST',
      body,
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Request body must be valid JSON' });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  }
});

test('desktop acknowledgements project only known command result fields', () => {
  assert.deepEqual(commandResult({ x: 0, y: 42, text: 'ok', extra: 'private' }), {
    x: 0,
    y: 42,
    text: 'ok',
  });
  for (const value of [false, null, [], { error: 3 }, { y: Infinity }, { x: '2' }])
    assert.throws(() => commandResult(value), /Invalid command result/);
});
