import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthClient, consentUrl } from '../web/lib/auth.ts';
import { proxy } from '../web/lib/proxy.server.ts';
import { OKTA_SIGN_IN_PATH } from '../shared/contracts/session.ts';

test('password submissions stay local and successful responses require explicit confirmation', async () => {
  const calls: string[] = [];
  const auth = createAuthClient(async (path, init) => {
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.mode, 'same-origin');
    assert.equal(init?.cache, 'no-store');
    calls.push(String(path));
    if (path === '/login') return Response.json({ ok: true });
    assert.ok(!init?.body || init.body === '{}');
    return Response.json({ authorizationUrl: 'https://login.example/authorize?state=123' });
  });
  assert.equal(await auth.login('password', 'secret'), null);
  assert.equal(await auth.login('oidc', 'secret'), 'https://login.example/authorize?state=123');
  await assert.rejects(auth.login('render-okta', 'secret'), /Invalid sign-in/);
  assert.deepEqual(calls, ['/login', '/api/auth/login', '/api/auth/login']);
  const okta = createAuthClient(async () => Response.json({ authorizationUrl: OKTA_SIGN_IN_PATH }));
  assert.equal(await okta.login('render-okta', ''), OKTA_SIGN_IN_PATH);
  await assert.rejects(okta.login('password', ''), /confirmed/);
});

test('invalid login configuration and unsafe consent destinations fail closed', async () => {
  for (const value of [
    'javascript:void(0)',
    '//other.example',
    'http://login.example',
    'https://user:pass@login.example',
    ['https://login.example'],
    null,
  ])
    assert.throws(() => consentUrl(value));
  const client = createAuthClient(async () => Response.json({ mode: 'unknown', configured: true }));
  await assert.rejects(client.config(), /configuration/);
  await assert.rejects(client.logout(), /confirmed/);
  await assert.rejects(client.session(new AbortController().signal), { status: 403 });
});

test('a non-JSON session denial still clears private access', async () => {
  for (const status of [401, 403]) {
    const client = createAuthClient(async () => new Response('gateway failure', { status }));
    await assert.rejects(client.session(new AbortController().signal), { status });
  }
});

test('the frontend proxy rejects non-operator paths before forwarding headers', async () => {
  for (const path of [
    '/internal/tasks',
    '/bridge/guest',
    '//other.example/api/state',
    '/api/%2e%2e/internal',
  ]) {
    const result = await proxy({ request: new Request('https://hub.example' + path) });
    assert.equal(result.status, 404);
  }
});

test('guided setup exposes only the workspace fallback flag to the sign-in form', async () => {
  const client = createAuthClient(async () =>
    Response.json({ mode: 'setup', guided: true, needsWorkspace: true, workspaceId: 'private' }),
  );
  assert.deepEqual(await client.config(), { mode: 'setup', guided: true, needsWorkspace: true });
});

test('team setup, invite redemption and key sign-in stay local and require confirmation', async () => {
  const paths: string[] = [];
  let confirmed = true;
  const client = createAuthClient(async (path, init) => {
    assert.equal(init?.mode, 'same-origin');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.cache, 'no-store');
    paths.push(String(path));
    if (path === '/api/auth/config')
      return Response.json(
        confirmed ? { mode: 'setup' } : { mode: 'team-key', configured: true, invitations: true },
      );
    assert.equal(init?.method, 'POST');
    return Response.json({ ok: confirmed });
  });
  const owner = { name: 'Lee', company: 'Test', subject: 'subject', code: 'test' };
  const member = { name: 'Sam', subject: 'other', invite: 'invite' };
  assert.deepEqual(await client.config(), { mode: 'setup' });
  await client.setup(owner);
  await client.join(member);
  assert.equal(await client.login('team-key', 'test'), null);
  assert.deepEqual(paths, ['/api/auth/config', '/api/setup', '/api/auth/join', '/login']);
  confirmed = false;
  assert.deepEqual(await client.config(), { mode: 'team-key', invitations: true });
  await assert.rejects(client.setup(owner), /confirmed/);
  await assert.rejects(client.join(member), /confirmed/);
  await assert.rejects(client.login('team-key', 'test'), /confirmed/);
});
