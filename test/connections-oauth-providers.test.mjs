import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { OAuthBroker } from '../src/connections/oauth.ts';

const redirectUri = 'https://bots.example/callback';
const scope = { userId: 'user-a', workspaceId: 'workspace-a' };
const base = () => ({
  resource: 'https://www.googleapis.com/', issuer: 'https://accounts.google.com',
  authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth', tokenEndpoint: 'https://oauth2.googleapis.com/token',
  clientId: 'registered-client', clientSecret: 'CLIENT_SECRET_CANARY', tokenEndpointAuthMethod: 'client_secret_post',
  scopes: ['https://www.googleapis.com/auth/drive.readonly'], includeResource: false,
});
function fixture(t, { provider = base(), tokens, response, fetch } = {}) {
  const calls = [];
  const broker = new OAuthBroker({ redirectUri, scope, now: () => 1_000_000, fetch: async (url, init) => {
    calls.push({ url, init });
    if (fetch) return fetch(url, init);
    if (response) return response();
    return Response.json(tokens ?? { access_token: 'ACCESS_CANARY', token_type: 'Bearer', expires_in: 3600, scope: provider.scopes.join(provider.tokenScopeSeparator ?? ' '), refresh_token: 'REFRESH_CANARY', id_token: 'ID_CANARY' });
  } });
  t.after(() => broker.close());
  const begin = extra => broker.begin({ connectionId: 'connection-a', endpoint: provider.resource, sessionId: 'session-a', ...scope, provider, ...extra });
  const callback = result => `${redirectUri}?${new URLSearchParams({ state: new URL(result.authorizationUrl).searchParams.get('state'), code: 'CODE_CANARY' })}`;
  const complete = (start, extra) => broker.complete({ callbackUrl: callback(start), sessionId: 'session-a', ...scope, ...extra });
  return { broker, calls, provider, begin, complete, callback };
}

test('registered Google client supports pinned cross-origin endpoints and confines its secret', async t => {
  const f = fixture(t), start = await f.begin({ clientId: 'caller-override', scopes: ['caller:scope'] });
  assert.equal(f.calls.length, 0, 'registered clients must not use discovery or DCR');
  const url = new URL(start.authorizationUrl);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('client_id'), 'registered-client');
  assert.equal(url.searchParams.get('scope'), f.provider.scopes[0]);
  assert.equal(url.searchParams.has('resource'), false);
  assert.equal(url.searchParams.has('client_secret'), false);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(JSON.stringify(start).includes('CANARY'), false);
  assert.equal(JSON.stringify(f.broker), '{}');
  const result = await f.complete(start);
  assert.deepEqual(result, { connectionId: 'connection-a', accessToken: 'ACCESS_CANARY', expiresAt: 4_600_000, issuer: 'https://accounts.google.com', clientId: 'registered-client', scopes: f.provider.scopes });
  const { url: tokenUrl, init } = f.calls[0], params = new URLSearchParams(init.body);
  assert.equal(tokenUrl, 'https://oauth2.googleapis.com/token');
  assert.equal(init.redirect, 'error');
  assert.equal(init.method, 'POST');
  assert.equal(params.get('client_id'), 'registered-client');
  assert.equal(params.get('client_secret'), 'CLIENT_SECRET_CANARY');
  assert.equal(params.get('redirect_uri'), redirectUri);
  assert.equal(params.get('code'), 'CODE_CANARY');
  assert.equal(params.has('resource'), false);
  assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
  for (const secret of ['CLIENT_SECRET_CANARY', 'REFRESH_CANARY', 'ID_CANARY']) assert.equal(JSON.stringify(result).includes(secret), false);
  await assert.rejects(f.complete(start), { code: 'invalid_callback' });
  assert.equal(f.calls.length, 1);
});

test('registered provider snapshot cannot be rebound after authorization starts', async t => {
  const f = fixture(t), originalScope = f.provider.scopes[0], start = await f.begin();
  f.provider.tokenEndpoint = 'https://attacker.example/token';
  f.provider.clientId = 'changed'; f.provider.clientSecret = 'CHANGED_SECRET'; f.provider.scopes[0] = 'changed';
  // Response must reflect the issued grant, not the changed fixture configuration.
  const resultPromise = f.complete(start);
  await assert.rejects(resultPromise, { code: 'insufficient_scope' });
  assert.equal(f.calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(new URLSearchParams(f.calls[0].init.body).get('client_secret'), 'CLIENT_SECRET_CANARY');
  assert.equal(start.metadata.scopes[0], originalScope);
});

test('registered Basic clients form-encode both credentials and do not duplicate them in the body', async t => {
  const provider = { ...base(), clientId: 'client:identifier', clientSecret: 'secret :+/=', tokenEndpointAuthMethod: 'client_secret_basic', includeResource: true };
  const f = fixture(t, { provider }), start = await f.begin();
  assert.equal(new URL(start.authorizationUrl).searchParams.get('resource'), provider.resource);
  await f.complete(start);
  const { init } = f.calls[0], body = new URLSearchParams(init.body);
  assert.equal(Buffer.from(init.headers.Authorization.slice(6), 'base64').toString(), 'client%3Aidentifier:secret+%3A%2B%2F%3D');
  assert.equal(body.has('client_id'), false); assert.equal(body.has('client_secret'), false);
  assert.equal(body.get('resource'), provider.resource);
  assert.equal(JSON.stringify(start).includes('secret'), false);
});

test('registered profiles require exact resource and valid server-only credentials', async t => {
  for (const change of [
    { resource: 'https://attacker.example/' }, { tokenEndpoint: 'http://127.0.0.1/token' },
    { authorizationEndpoint: 'https://user:secret@accounts.google.com/auth' }, { issuer: 'https://accounts.google.com/#fragment' },
    { clientId: '' }, { clientSecret: undefined }, { clientSecret: 'SECRET\r\nINJECTION' },
    { tokenEndpointAuthMethod: 'unknown' }, { tokenEndpointAuthMethod: 'none' },
    { includeResource: 'false' }, { allowMissingExpiry: 'true' }, { tokenResponseProfile: 'unknown' },
    { tokenScopeSeparator: ';' }, { authorizationScopeParameter: 'client_secret' },
  ]) {
    const provider = { ...base(), ...change }, f = fixture(t, { provider });
    await assert.rejects(f.begin({ endpoint: base().resource }), error => !error.message.includes('SECRET'));
    assert.equal(f.calls.length, 0);
  }
});

test('registered GitHub public PKCE client can explicitly bound a missing upstream expiry', async t => {
  const provider = { resource: 'https://api.github.com/', issuer: 'https://github.com', authorizationEndpoint: 'https://github.com/login/oauth/authorize', tokenEndpoint: 'https://github.com/login/oauth/access_token', clientId: 'github-app', tokenEndpointAuthMethod: 'none', scopes: ['read:user', 'repo'], tokenScopeSeparator: ',', includeResource: false, allowMissingExpiry: true };
  const f = fixture(t, { provider, tokens: { access_token: 'GITHUB_ACCESS', token_type: 'bearer', scope: 'read:user,repo' } }), start = await f.begin();
  const result = await f.complete(start), params = new URLSearchParams(f.calls[0].init.body);
  assert.equal(result.expiresAt, 1_000_000 + 8 * 3600_000);
  assert.deepEqual(result.scopes, ['read:user', 'repo']);
  assert.equal(params.has('client_secret'), false);
  assert.ok(params.get('code_verifier'));
  assert.equal(new URL(start.authorizationUrl).searchParams.get('scope'), 'read:user repo');
  assert.equal(new URL(start.authorizationUrl).searchParams.has('offline_access'), false);
  const strict = fixture(t, { provider: { ...provider, allowMissingExpiry: false }, tokens: { access_token: 'GITHUB_ACCESS', token_type: 'bearer', scope: 'read:user,repo' } });
  await assert.rejects(strict.complete(await strict.begin()), { code: 'unsupported_auth' });
  for (const expires_in of [0, -1, '3600', null]) {
    const invalid = fixture(t, { provider, tokens: { access_token: 'GITHUB_ACCESS', token_type: 'bearer', expires_in, scope: 'read:user,repo' } });
    await assert.rejects(invalid.complete(await invalid.begin()), { code: 'unsupported_auth' });
  }
});

test('Slack user OAuth normalizes only a verified user response and its comma-delimited scopes', async t => {
  const provider = { ...base(), resource: 'https://mcp.slack.com/mcp', issuer: 'https://mcp.slack.com', authorizationEndpoint: 'https://slack.com/oauth/v2_user/authorize', tokenEndpoint: 'https://slack.com/api/oauth.v2.user.access', scopes: ['search:read', 'channels:read'], authorizationScopeSeparator: ',', tokenScopeSeparator: ',', tokenResponseProfile: 'slack-user', allowMissingExpiry: true };
  const f = fixture(t, { provider, tokens: { ok: true, access_token: 'SLACK_USER_ACCESS', token_type: 'user', authed_user: { id: 'U123', scope: 'search:read,channels:read' }, id_token: 'DISCARD_ID' } });
  const start = await f.begin();
  assert.equal(new URL(start.authorizationUrl).searchParams.get('scope'), 'search:read,channels:read');
  const result = await f.complete(start);
  assert.equal(result.accessToken, 'SLACK_USER_ACCESS');
  assert.deepEqual(result.scopes, provider.scopes);
  assert.equal(result.expiresAt, 1_000_000 + 8 * 3600_000);
  assert.equal(JSON.stringify(result).includes('DISCARD_ID'), false);
  // The user endpoint also follows RFC OAuth: no `ok`, Bearer type, and
  // space-delimited scopes. It must not be mistaken for a bot-token response.
  for (const scope of ['search:read channels:read', 'search:read,channels:read']) {
    const standard = fixture(t, { provider, tokens: { access_token: 'SLACK_USER_ACCESS', token_type: 'Bearer', scope } });
    const connected = await standard.complete(await standard.begin());
    assert.equal(connected.accessToken, 'SLACK_USER_ACCESS');
    assert.deepEqual(connected.scopes, provider.scopes);
    assert.equal(connected.expiresAt, 1_000_000 + 8 * 3600_000);
  }
  for (const tokens of [
    { ok: false, error: 'CLIENT_SECRET_CANARY' },
    { ok: true, access_token: 'BOT_TOKEN', token_type: 'bot', scope: 'search:read,channels:read' },
    { ok: true, authed_user: { access_token: 'NESTED_TOKEN', token_type: 'user', scope: 'search:read,channels:read' } },
    { ok: false, access_token: 'TOKEN', token_type: 'Bearer', scope: 'search:read channels:read' },
    { access_token: 'TOKEN', token_type: 'bot', scope: 'search:read channels:read' },
    { access_token: 'TOKEN', token_type: 'Bearer', scope: 'channels:read' },
  ]) {
    const invalid = fixture(t, { provider, tokens });
    await assert.rejects(invalid.complete(await invalid.begin()), error => !/CANARY|TOKEN/.test(error.message));
  }
});

test('registered callbacks retain tenant/session fences and never repeat an uncertain confidential exchange', async t => {
  const f = fixture(t, { fetch: async () => { throw new Error('CLIENT_SECRET_CANARY'); } }), start = await f.begin();
  await assert.rejects(f.complete(start, { userId: 'user-b' }), { code: 'forbidden' });
  await assert.rejects(f.complete(start, { sessionId: 'session-b' }), { code: 'invalid_callback' });
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.complete(start), error => error.code === 'reconnect_required' && !error.message.includes('CANARY'));
  await assert.rejects(f.complete(start), { code: 'invalid_callback' });
  assert.equal(f.calls.length, 1);
  const cancelled = fixture(t), pending = await cancelled.begin();
  cancelled.broker.clearSession('session-a');
  await assert.rejects(cancelled.complete(pending), { code: 'invalid_callback' });
  assert.equal(cancelled.calls.length, 0);
});

test('HTTP 200 token responses with an OAuth error fail closed without leaking provider details', async t => {
  for (const error of ['CLIENT_SECRET_CANARY', null, { description: 'CLIENT_SECRET_CANARY' }]) {
    const f = fixture(t, { tokens: { access_token: 'ACCESS_CANARY', token_type: 'Bearer', expires_in: 3600, error } });
    const start = await f.begin();
    await assert.rejects(f.complete(start), failure => failure.code === 'reconnect_required' && !/CANARY/.test(failure.message));
    await assert.rejects(f.complete(start), { code: 'invalid_callback' });
    assert.equal(f.calls.length, 1);
  }
});
