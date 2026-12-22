import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { generateKeyPairSync, sign } from 'node:crypto';
import { testStore } from './database.mjs';
import { createApp } from '../src/server.ts';

test('HTTP OIDC: browser login, callback, CSRF, password fallback rejection and connector invalidation', async t => {
  const issuer = 'https://identity.example.test', appUrl = 'https://bots.example.test';
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let nonce, exchanges = 0;
  const fetchIdentity = async (url) => {
    const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    if (String(url).endsWith('/.well-known/openid-configuration')) return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'] });
    if (String(url).endsWith('/jwks')) return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'key', use: 'sig', alg: 'RS256' }] });
    if (String(url).endsWith('/token')) {
      exchanges++;
      const now = Math.floor(Date.now() / 1000);
      const input = [ { alg: 'RS256', kid: 'key' }, { iss: issuer, aud: 'client', sub: 'operator', nonce, iat: now, exp: now + 3600 } ].map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
      return json({ token_type: 'Bearer', access_token: 'HTTP_ACCESS_CANARY', refresh_token: 'HTTP_REFRESH_CANARY', id_token: `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}` });
    }
    throw new Error('Unexpected identity URL');
  };
  const store = await testStore();
  const app = await createApp({ port: 0, appUrl, publicUrl: appUrl, secureCookies: true, password: 'legacy-password-cannot-work', bridgeSecret: 'b'.repeat(40), seconds: 600, agentConfigured: false,
    oidc: { issuer, clientId: 'client', allowedSubject: 'operator', redirectUri: `${appUrl}/api/auth/callback` },
  }, { dispatch: async () => { throw new Error('Login must not dispatch compute'); }, terminate: async () => {}, identity: { fetch: fetchIdentity } }, store);
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const req = (path, body, headers = {}) => fetch(base + path, { redirect: 'manual', method: body === undefined ? 'GET' : 'POST', headers: { ...(body === undefined ? {} : { Origin: appUrl, 'Content-Type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.deepEqual(await (await req('/api/auth/config')).json(), { mode: 'oidc', configured: true });
  assert.equal((await req('/api/state')).status, 401);
  assert.equal((await req('/login', { password: 'legacy-password-cannot-work' })).status, 403);
  assert.equal((await req('/api/auth/login', {}, { Origin: 'https://attacker.example.test' })).status, 403);
  const begin = await req('/api/auth/login', {}), auth = new URL((await begin.json()).authorizationUrl);
  nonce = auth.searchParams.get('nonce');
  const flowCookie = begin.headers.getSetCookie()[0].split(';')[0];
  const callback = `/api/auth/callback?code=fixture-code&state=${auth.searchParams.get('state')}`;
  assert.equal((await req(callback)).headers.get('location'), '/?auth_error=sign_in_failed');
  assert.equal(exchanges, 0);
  const completed = await req(callback, undefined, { Cookie: flowCookie });
  assert.equal(completed.status, 303); assert.equal(completed.headers.get('location'), '/');
  const cookie = completed.headers.getSetCookie().find(v => v.startsWith('__Host-render_bots_oidc=')).split(';')[0];
  const session = app.identity.authenticate(cookie);
  assert.ok(session);
  assert.equal((await req('/api/state', undefined, { Cookie: cookie })).status, 200);
  assert.equal((await req(callback, undefined, { Cookie: flowCookie })).headers.get('location'), '/?auth_error=sign_in_failed');
  assert.equal(exchanges, 1);
  assert.equal((await req('/api/auth/logout', {}, { Cookie: cookie, Origin: 'https://attacker.example.test' })).status, 403);
  assert.ok(app.identity.authenticate(cookie));
  const ended = [], clear = app.connections.clearSession.bind(app.connections);
  app.connections.clearSession = id => { ended.push(id); clear(id); };
  const logout = await req('/api/auth/logout', {}, { Cookie: cookie });
  assert.equal(logout.status, 200); assert.deepEqual(ended, [session.id]);
  assert.equal((await req('/api/state', undefined, { Cookie: cookie })).status, 401);
  assert.doesNotMatch(JSON.stringify([...completed.headers, await logout.json(), session]), /HTTP_ACCESS_CANARY|HTTP_REFRESH_CANARY/);
});
