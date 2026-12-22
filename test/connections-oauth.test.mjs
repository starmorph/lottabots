import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { OAuthBroker } from '../src/connections/oauth.ts';

const endpoint = 'https://service.example/mcp';
const redirectUri = 'http://127.0.0.1:4320/api/connections/callback';
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
function fixture({ issuer = 'https://service.example', resource = {}, metadata = {}, tokens = {}, registration = {}, handle } = {}) {
  let now = 1_000_000;
  const calls = [];
  const authorization = {
    issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, registration_endpoint: `${issuer}/register`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    ...metadata,
  };
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (handle) { const result = await handle(String(url), init); if (result !== undefined) return result; }
    if (String(url) === 'https://service.example/.well-known/oauth-protected-resource/mcp') return json({ resource: endpoint, authorization_servers: [issuer], scopes_supported: ['read', 'offline_access'], ...resource });
    if (String(url) === `${issuer}/.well-known/oauth-authorization-server` || String(url) === `${new URL(issuer).origin}/.well-known/oauth-authorization-server${new URL(issuer).pathname === '/' ? '' : new URL(issuer).pathname}`) return json(authorization);
    if (String(url) === `${issuer}/register`) return json({ client_id: 'public-client', token_endpoint_auth_method: 'none', ...registration });
    if (String(url) === `${issuer}/token`) return json({ access_token: 'ACCESS_CANARY', token_type: 'Bearer', expires_in: 3600, refresh_token: 'REFRESH_CANARY', id_token: 'ID_CANARY', scope: 'read', ...tokens });
    return new Response(null, { status: 404 });
  };
  const broker = new OAuthBroker({ fetch, now: () => now, redirectUri });
  const begin = options => broker.begin({ connectionId: 'connection-1', endpoint, sessionId: 'session-1', ...options });
  const callback = (result, extra = {}) => {
    const url = new URL(redirectUri);
    url.search = new URLSearchParams({ state: new URL(result.authorizationUrl).searchParams.get('state'), code: 'CODE_CANARY', ...extra });
    return url.href;
  };
  return { broker, begin, callback, calls, advance: duration => { now += duration; } };
}

test('OAuth uses PKCE, resource binding and ephemeral tokens without offline access', async () => {
  const f = fixture(), start = await f.begin();
  const url = new URL(start.authorizationUrl);
  assert.equal(url.searchParams.get('scope'), 'read');
  assert.equal(url.searchParams.get('resource'), endpoint);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
  assert.equal(start.metadata.clientId, 'public-client');
  const result = await f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' });
  assert.deepEqual(result, { connectionId: 'connection-1', accessToken: 'ACCESS_CANARY', expiresAt: 4_600_000, issuer: 'https://service.example', clientId: 'public-client', scopes: ['read'] });
  const exchange = new URLSearchParams(f.calls.find(c => c.url.endsWith('/token')).init.body);
  assert.equal(exchange.get('resource'), endpoint);
  assert.equal(createHash('sha256').update(exchange.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(exchange.get('code'), 'CODE_CANARY');
  assert.equal(JSON.stringify(f.broker), '{}');
  assert.equal(JSON.stringify(start).includes('CANARY'), false);
  assert.equal(JSON.stringify(result).includes('REFRESH_CANARY'), false);
  assert.equal(JSON.stringify(result).includes('ID_CANARY'), false);
  await assert.rejects(f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' }), { code: 'invalid_callback' });
  assert.equal(f.calls.filter(c => c.url.endsWith('/token')).length, 1);
});

test('OAuth callback is bound to browser session and exact registered address', async () => {
  const f = fixture(), start = await f.begin();
  await assert.rejects(f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'other-session' }), { code: 'invalid_callback' });
  await assert.rejects(f.broker.complete({ callbackUrl: f.callback(start).replace('127.0.0.1', 'attacker.example'), sessionId: 'session-1' }), { code: 'invalid_callback' });
  await assert.rejects(f.broker.complete({ callbackUrl: `${f.callback(start)}&code=second`, sessionId: 'session-1' }), { code: 'invalid_callback' });
  await assert.rejects(f.broker.complete({ callbackUrl: `${f.callback(start)}#fragment`, sessionId: 'session-1' }), { code: 'invalid_callback' });
  assert.equal(f.calls.filter(c => c.url.endsWith('/token')).length, 0);
  await f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' });
});

test('wrong issuer, denied consent and expired callbacks never exchange codes', async () => {
  for (const mode of ['issuer', 'denied', 'expired']) {
    const f = fixture(), start = await f.begin();
    const extra = mode === 'issuer' ? { iss: 'https://attacker.example' } : mode === 'denied' ? { error: 'access_denied', error_description: 'SECRET_ERROR' } : {};
    if (mode === 'expired') f.advance(600_001);
    await assert.rejects(f.broker.complete({ callbackUrl: f.callback(start, extra), sessionId: 'session-1' }), error => !error.message.includes('SECRET_ERROR'));
    assert.equal(f.calls.filter(c => c.url.endsWith('/token')).length, 0);
  }
});

test('cross-origin issuers require explicit trust before registration or navigation', async () => {
  const f = fixture({ issuer: 'https://identity.example' });
  await assert.rejects(f.begin(), error => error.code === 'trust_required' && error.authorizationOrigin === 'https://identity.example');
  assert.equal(f.calls.some(c => c.init.method === 'POST'), false);
  const result = await f.begin({ trustedAuthorizationOrigins: ['https://identity.example'] });
  assert.equal(new URL(result.authorizationUrl).origin, 'https://identity.example');
});

test('metadata validates issuer, resource, PKCE, grant and endpoint origins', async () => {
  const cases = [
    { resource: { resource: 'https://other.example/mcp' } },
    { metadata: { issuer: 'https://other.example' } },
    { metadata: { code_challenge_methods_supported: ['plain'] } },
    { metadata: { response_types_supported: ['token'] } },
    { metadata: { grant_types_supported: ['client_credentials'] } },
    { metadata: { token_endpoint_auth_methods_supported: ['client_secret_basic'] } },
    { metadata: { token_endpoint: 'https://other.example/token' } },
    { metadata: { authorization_endpoint: 'https://other.example/authorize' } },
    { metadata: { registration_endpoint: 'https://other.example/register' } },
    { metadata: { token_endpoint: 'http://127.0.0.1/token' } },
  ];
  for (const options of cases) {
    const f = fixture(options);
    await assert.rejects(f.begin());
    assert.equal(f.calls.some(c => c.init.method === 'POST'), false);
  }
});

test('resource metadata root and issuer OIDC fallback are supported without mutation retries', async () => {
  const issuer = 'https://identity.example/tenant';
  const f = fixture({ issuer, handle: async url => {
    if (url.endsWith('/.well-known/oauth-protected-resource/mcp') || url.includes('/.well-known/oauth-authorization-server') || url.includes('/.well-known/openid-configuration/tenant')) return new Response(null, { status: 404 });
    if (url.endsWith('/.well-known/oauth-protected-resource')) return json({ resource: endpoint, authorization_servers: [issuer] });
    if (url === `${issuer}/.well-known/openid-configuration`) return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
  } });
  const start = await f.begin({ clientId: 'known-public-client', trustedAuthorizationOrigins: ['https://identity.example'] });
  assert.equal(start.metadata.issuer, issuer);
  assert.equal(f.calls.some(c => c.url.endsWith('/register')), false);
});

test('pre-registered clients and CIMD avoid registration; registration secrets are rejected', async () => {
  const registered = fixture();
  assert.equal((await registered.begin({ clientId: 'existing-client' })).metadata.clientId, 'existing-client');
  assert.equal(registered.calls.some(c => c.url.endsWith('/register')), false);
  const broker = new OAuthBroker({ redirectUri, clientMetadataUrl: 'https://app.example/oauth/client.json', fetch: async (url, init) => {
    if (url.endsWith('/.well-known/oauth-protected-resource/mcp')) return json({ resource: endpoint, authorization_servers: ['https://service.example'] });
    return json({ issuer: 'https://service.example', authorization_endpoint: 'https://service.example/authorize', token_endpoint: 'https://service.example/token', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], client_id_metadata_document_supported: true });
  } });
  assert.equal((await broker.begin({ endpoint, connectionId: 'c', sessionId: 's' })).metadata.clientId, 'https://app.example/oauth/client.json');
  const secret = fixture({ registration: { client_secret: 'SECRET_CANARY' } });
  await assert.rejects(secret.begin(), error => error.code === 'unsupported_auth' && !error.message.includes('SECRET_CANARY'));
});

test('client registrations are reused only for their issuer and redirect', async () => {
  const f = fixture();
  await f.begin(); await f.begin();
  assert.equal(f.calls.filter(c => c.url.endsWith('/register')).length, 1);
});

test('uncertain registration and token exchanges are sent once with sanitized errors', async () => {
  const f = fixture({ handle: async url => { if (url.endsWith('/register')) throw new Error('SECRET_CANARY'); } });
  await assert.rejects(f.begin(), error => error.code === 'registration_unknown' && !error.message.includes('SECRET_CANARY'));
  await assert.rejects(f.begin(), { code: 'registration_unknown' });
  assert.equal(f.calls.filter(c => c.url.endsWith('/register')).length, 1);
  const t = fixture({ handle: async url => { if (url.endsWith('/token')) throw new Error('SECRET_CANARY'); } });
  const start = await t.begin();
  await assert.rejects(t.broker.complete({ callbackUrl: t.callback(start), sessionId: 'session-1' }), error => error.code === 'reconnect_required' && !error.message.includes('SECRET_CANARY'));
  await assert.rejects(t.broker.complete({ callbackUrl: t.callback(start), sessionId: 'session-1' }));
  assert.equal(t.calls.filter(c => c.url.endsWith('/token')).length, 1);
});

test('missing expiry, wrong audience and missing granted scope fail closed', async () => {
  for (const tokens of [{ expires_in: undefined }, { expires_in: -1 }, { expires_in: '3600' }, { token_type: 'mac' }, { resource: 'https://other.example' }, { scope: '' }, { access_token: 'Bearer\r\nINJECTION' }]) {
    const f = fixture({ tokens }), start = await f.begin();
    await assert.rejects(f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' }));
  }
  const f = fixture({ tokens: { expires_in: 99_999_999 } }), start = await f.begin();
  assert.equal((await f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' })).expiresAt, 1_000_000 + 8 * 3600_000);
});

test('logout, disconnect, restart and expired flow invalidate credentials before exchange', async () => {
  for (const cancel of [f => f.broker.clearSession('session-1'), f => f.broker.cancel('connection-1'), f => f.broker.close()]) {
    const f = fixture(), start = await f.begin(); cancel(f);
    await assert.rejects(f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' }));
    assert.equal(f.calls.filter(c => c.url.endsWith('/token')).length, 0);
  }
  const f = fixture(), start = await f.begin(), restarted = fixture();
  await assert.rejects(restarted.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' }));
});

test('logout during an in-flight code exchange cannot resurrect a connection', async () => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const f = fixture({ handle: async url => {
    if (url.endsWith('/token')) { entered(); return new Promise(resolve => { release = () => resolve(json({ access_token: 'ACCESS_CANARY', expires_in: 3600, token_type: 'bearer', scope: 'read' })); }); }
  } });
  const start = await f.begin();
  const completing = f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' });
  await started;
  f.broker.clearSession('session-1'); release();
  await assert.rejects(completing, { code: 'reconnect_required' });
});

test('idle authorization flows are pruned by an unref timer without another request', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(), start = await f.begin();
  t.after(() => f.broker.close());
  f.advance(600_001);
  t.mock.timers.tick(30_000);
  // Reverse the injected clock to prove the timer removed the flow rather than
  // complete() merely refusing its expiry when this next request arrives.
  f.advance(-600_001);
  await assert.rejects(f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' }), { code: 'invalid_callback' });
  assert.equal(f.calls.some(c => c.url.endsWith('/token')), false);
});

test('discovery rejects followed redirects and cancels rejected response bodies', async () => {
  for (const kind of ['redirect', 'error', 'not-found']) {
    let cancelled = 0;
    const f = fixture({ handle: async url => {
      if (url.endsWith('/.well-known/oauth-protected-resource/mcp')) {
        const response = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: kind === 'error' ? 503 : kind === 'not-found' ? 404 : 200 });
        if (kind === 'redirect') Object.defineProperty(response, 'redirected', { value: true });
        return response;
      }
    } });
    await assert.rejects(f.begin());
    assert.equal(cancelled, 1);
    assert.equal(f.calls.some(c => c.init.method === 'POST'), false);
    f.broker.close();
  }
});

test('concurrent connections share one client registration and uncertain creates remain blocked', async () => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const f = fixture({ handle: async url => {
    if (url.endsWith('/register')) {
      entered();
      return new Promise(resolve => { release = () => resolve(new Response('SECRET_ERROR', { status: 503 })); });
    }
  } });
  const first = f.begin();
  await started;
  const second = f.begin({ connectionId: 'connection-2' });
  const firstRejected = assert.rejects(first, { code: 'registration_unknown' });
  const secondRejected = assert.rejects(second, { code: 'registration_unknown' });
  release();
  await Promise.all([firstRejected, secondRejected]);
  await assert.rejects(f.begin(), { code: 'registration_unknown' });
  assert.equal(f.calls.filter(c => c.url.endsWith('/register')).length, 1);
  assert.equal((await f.begin({ clientId: 'reviewed-existing-client' })).metadata.clientId, 'reviewed-existing-client');
  f.broker.close();
});

test('registration and code exchanges reject redirects and cancel their bodies', async () => {
  for (const operation of ['register', 'token']) {
    let cancelled = 0;
    const f = fixture({ handle: async url => {
      if (url.endsWith(`/${operation}`)) {
        const response = new Response(new ReadableStream({ cancel() { cancelled++; } }));
        Object.defineProperty(response, 'redirected', { value: true });
        return response;
      }
    } });
    if (operation === 'register') await assert.rejects(f.begin(), { code: 'registration_unknown' });
    else {
      const start = await f.begin();
      await assert.rejects(f.broker.complete({ callbackUrl: f.callback(start), sessionId: 'session-1' }), { code: 'reconnect_required' });
    }
    assert.equal(cancelled, 1);
    f.broker.close();
  }
});
