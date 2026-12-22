import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { workspaceSecret } from '../src/tenancy/capability.ts';
import { workflowScope, callbackOrigin } from '../src/tenancy/workflow-callback.ts';
import { parseJson } from '../shared/contracts/validation.ts';
import { relay } from '../src/worker-relay.ts';

const scope = {
  userId: 'usr_' + randomUUID(),
  workspaceId: 'ws_' + randomUUID(),
  authorizationVersion: 3,
};
const id = randomUUID(),
  origin = 'https://assigned-app.onrender.com',
  secret = randomBytes(32).toString('hex');
const env = { BRIDGE_SECRET: secret };
test('hosted workers use signed callback origins for bots, desktops and drives without RELAY_URL', async () => {
  for (const [name, route] of [
    ['run-bot', 'tasks/' + id],
    ['start-workspace', id],
    ['inspect-drive', 'drive-reads/' + id],
    ['edit-drive', 'drive-reads/' + id],
  ]) {
    const context = workflowScope(scope, secret, origin, name, id);
    const wire = JSON.stringify(context);
    assert.ok(!wire.includes(secret) && !wire.includes(workspaceSecret(secret, scope)));
    let count = 0;
    const request: typeof fetch = async (url, options) => {
      count++;
      assert.equal(
        String(url),
        origin + '/workspaces/' + scope.workspaceId + '/internal/' + route + '/claim',
      );
      assert.equal(options?.redirect, 'error');
      assert.equal(
        new Headers(options?.headers).get('authorization'),
        'Bearer ' + workspaceSecret(secret, scope),
      );
      return Response.json({ ok: true });
    };
    await relay(route, 'claim', {}, parseJson(wire), { env, request });
    assert.equal(count, 1);
  }
});
test('unsigned, modified, expired or misdirected callbacks never send a request', async (t) => {
  const signed = workflowScope(scope, secret, origin, 'run-bot', id);
  const route = 'tasks/' + id;
  let calls = 0;
  const request: typeof fetch = async () => {
    calls++;
    return Response.json({});
  };
  for (const context of [
    null,
    scope,
    { ...signed, authorizationVersion: 4 },
    { ...signed, userId: 'usr_' + randomUUID() },
    { ...signed, workspaceId: 'ws_' + randomUUID() },
    { ...signed, callback: { ...signed.callback, origin: 'https://other.example' } },
    { ...signed, callback: { ...signed.callback, expires: signed.callback.expires + 10000 } },
    { ...signed, callback: { ...signed.callback, proof: 'invalid' } },
  ]) {
    await assert.rejects(relay(route, 'claim', {}, context, { env, request }));
  }
  await assert.rejects(relay('tasks/' + randomUUID(), 'claim', {}, signed, { env, request }));
  await assert.rejects(
    relay(route, 'claim', {}, signed, {
      env: { BRIDGE_SECRET: workspaceSecret(secret, scope) },
      request,
    }),
  );
  t.mock.method(Date, 'now', () => signed.callback.expires);
  await assert.rejects(relay(route, 'claim', {}, signed, { env, request }));
  assert.equal(calls, 0);
});
test('manual relay overrides and local development still work, unsafe origins cannot be signed', () => {
  for (const value of [
    'http://example.test',
    'https://user@example.test',
    'https://example.test/path',
    'https://localhost',
    'https://127.0.0.1',
    'https://example.test?x=1',
  ])
    assert.throws(() => workflowScope(scope, secret, value, 'run-bot', id));
  const signed = workflowScope(scope, secret, origin, 'run-bot', id);
  assert.equal(
    callbackOrigin({ RELAY_URL: 'https://custom.example/' }, signed, 'tasks/' + id),
    'https://custom.example',
  );
  assert.equal(
    callbackOrigin({ PUBLIC_URL: 'http://127.0.0.1:8080' }, undefined, id),
    'http://127.0.0.1:8080',
  );
});
