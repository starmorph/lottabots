import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createOidcIdentity, IdentityError } from '../src/identity/oidc.ts';

const issuer = 'https://identity.example.test';
const redirectUri = 'https://bots.example.test/auth/oidc/callback';
const clientId = 'render-bots-public';
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
function jwt(claims, { alg = 'RS256', privateKey = pair.privateKey } = {}) {
  const prefix = [Buffer.from(JSON.stringify({ alg, kid: 'test-key' })).toString('base64url'), Buffer.from(JSON.stringify(claims)).toString('base64url')].join('.');
  return `${prefix}.${sign('RSA-SHA256', Buffer.from(prefix), privateKey).toString('base64url')}`;
}
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const cookieHeader = value => value.split(';')[0];
function fixture(t, options = {}) {
  let time = Date.now(), current, exchanges = 0, jwksReads = 0;
  const ended = [], fetches = [];
  const metadata = {
    issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
    response_types_supported: ['code'], subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'], ...options.metadata,
  };
  const fetch = async (url, init = {}) => {
    fetches.push(String(url));
    assert.equal(init.redirect, 'error');
    if (String(url).endsWith('/.well-known/openid-configuration')) return json(metadata);
    if (String(url).endsWith('/jwks')) { jwksReads++; return json({ keys: [key] }); }
    if (String(url).endsWith('/token')) {
      exchanges++;
      if (options.exchange) await options.exchange();
      assert.equal(typeof init.body, 'string', 'guarded HTTPS transport expects serialized form bytes');
      const params = new URLSearchParams(init.body);
      if (options.config?.clientSecret) {
        const auth = new Headers(init.headers).get('authorization');
        assert.match(auth,/^Basic /);
        const credentials = Buffer.from(auth.slice(6),'base64').toString().split(':').map(decodeURIComponent);
        assert.deepEqual(credentials,[clientId, options.config.clientSecret]);
      } else assert.equal(params.get('client_id'), clientId);
      assert.equal(params.get('redirect_uri'), redirectUri);
      assert.equal(params.get('grant_type'), 'authorization_code');
      assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'), current.searchParams.get('code_challenge'));
      assert.equal(params.has('client_secret'), false);
      if (options.tokenError) throw new Error('secret=PROVIDER_CANARY_REFRESH_TOKEN');
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: issuer, sub: 'operator-123', aud: clientId, iat: now, exp: now + 3600, nonce: current.searchParams.get('nonce'), ...options.claims };
      const token = jwt(claims, options.jwt);
      return json({ token_type: 'Bearer', expires_in: 3600, access_token: 'PROVIDER_CANARY_ACCESS_TOKEN', refresh_token: 'PROVIDER_CANARY_REFRESH_TOKEN', id_token: token });
    }
    throw new Error('Unexpected HTTP request');
  };
  const identity = createOidcIdentity({ issuer, clientId, redirectUri, allowedSubject: 'operator-123', fetch, now: () => time, onSessionEnd: id => ended.push(id), ...options.config });
  t.after(() => identity.close());
  return {
    identity, ended, fetches,
    get exchanges() { return exchanges; }, get jwksReads() { return jwksReads; },
    advance(ms) { time += ms; },
    async begin(header) {
      const response = await identity.beginLogin(header);
      current = new URL(response.authorizationUrl);
      return { ...response, current, flowCookie: cookieHeader(response.setCookie), callbackUrl: `${redirectUri}?code=ONE_TIME_CODE&state=${current.searchParams.get('state')}` };
    },
  };
}

test('OIDC validates signed identity, PKCE and browser binding without returning or serializing upstream tokens', async t => {
  const f = fixture(t), start = await f.begin();
  assert.equal(start.current.searchParams.get('scope'), 'openid');
  assert.equal(start.current.searchParams.get('code_challenge_method'), 'S256');
  assert.match(start.setCookie, /HttpOnly; SameSite=Lax; Secure/);
  assert.doesNotMatch(start.setCookie, /Max-Age|Expires/);
  const result = await f.identity.completeLogin(start);
  assert.equal(f.exchanges, 1);
  assert.equal(f.jwksReads, 1, 'signature validation must fetch JWKS, not only trust HTTPS');
  assert.deepEqual(Object.keys(result.session).sort(), ['expiresAt', 'id', 'issuer', 'subject']);
  const cookie = cookieHeader(result.setCookies[0]);
  assert.deepEqual(f.identity.authenticate(cookie), result.session);
  assert.doesNotMatch(JSON.stringify([result, f.identity]), /PROVIDER_CANARY|ONE_TIME_CODE|code_verifier|id_token|refresh_token/);
  const copy = f.identity.authenticate(cookie); copy.subject = 'changed';
  assert.equal(f.identity.authenticate(cookie).subject, 'operator-123');
  assert.equal(f.identity.authenticate(`${cookie}; ${cookie}`), null, 'ambiguous duplicate cookies rejected');
  const logout = f.identity.logout(cookie);
  assert.equal(f.identity.authenticate(cookie), null);
  assert.deepEqual(f.ended, [result.session.id]);
  assert.ok(logout.setCookies.every(c => c.includes('Max-Age=0')));
});

test('OIDC rejects invalid claims and cryptographic signatures', async t => {
  const cases = [
    ['issuer', { claims: { iss: 'https://attacker.example.test' } }],
    ['audience', { claims: { aud: 'another-client' } }],
    ['multiple audiences without authorized party', { claims: { aud: [clientId, 'another-client'] } }],
    ['wrong authorized party', { claims: { aud: [clientId, 'another-client'], azp: 'another-client' } }],
    ['expired', { claims: { exp: Math.floor(Date.now() / 1000) - 600 } }],
    ['nonce', { claims: { nonce: 'attacker-nonce' } }],
    ['missing expiry', { claims: { exp: undefined } }],
    ['future issue time', { claims: { iat: Math.floor(Date.now() / 1000) + 3600 } }],
    ['wrong subject', { claims: { sub: 'other-operator' } }],
    ['signature', { jwt: { privateKey: otherPair.privateKey } }],
    ['unsigned algorithm', { jwt: { alg: 'none' } }],
  ];
  for (const [name, options] of cases) await t.test(name, async t => {
    const f = fixture(t, options), start = await f.begin();
    await assert.rejects(f.identity.completeLogin(start), error => error instanceof IdentityError && !String(error).includes('PROVIDER_CANARY'));
    await assert.rejects(f.identity.completeLogin(start), { code: 'invalid_callback' });
    assert.equal(f.exchanges, 1, 'bad identity cannot retry the code exchange');
  });
});

test('OIDC rejects wrong browser, state, redirect and duplicate callback parameters before exchange', async t => {
  const f = fixture(t), start = await f.begin();
  for (const input of [
    { ...start, flowCookie: '' },
    { ...start, flowCookie: `${f.identity.flowCookieName}=${'x'.repeat(43)}` },
    { ...start, callbackUrl: start.callbackUrl.replace('state=', 'state=bad') },
    { ...start, callbackUrl: start.callbackUrl.replace('bots.example.test', 'attacker.example.test') },
    { ...start, callbackUrl: start.callbackUrl.replace('bots.example.test', 'user:secret@bots.example.test') },
    { ...start, callbackUrl: `${start.callbackUrl}&state=duplicate` },
    { ...start, callbackUrl: `${start.callbackUrl}&code=duplicate` },
    { ...start, callbackUrl: `${start.callbackUrl}#fragment` },
  ]) await assert.rejects(f.identity.completeLogin(input), { code: 'invalid_callback' });
  assert.equal(f.exchanges, 0);
  await f.identity.completeLogin(start);
  await assert.rejects(f.identity.completeLogin(start), { code: 'invalid_callback' });
  assert.equal(f.exchanges, 1);
});

test('OIDC errors are sanitized and uncertain code exchanges cannot retry', async t => {
  const f = fixture(t, { tokenError: true }), start = await f.begin();
  await assert.rejects(f.identity.completeLogin(start), error => {
    assert.equal(error.code, 'sign_in_failed');
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack, /PROVIDER_CANARY/);
    return true;
  });
  await assert.rejects(f.identity.completeLogin(start), { code: 'invalid_callback' });
  assert.equal(f.exchanges, 1);
});

test('OIDC session expiry and process replacement require reauthentication', async t => {
  const f = fixture(t, { config: { sessionTtlMs: 1000 } }), result = await f.identity.completeLogin(await f.begin());
  const cookie = cookieHeader(result.setCookies[0]);
  const replacement = fixture(t);
  assert.equal(replacement.identity.authenticate(cookie), null);
  f.advance(1001);
  assert.equal(f.identity.authenticate(cookie), null);
  assert.deepEqual(f.ended, [result.session.id]);
  f.identity.close();
  assert.equal(f.identity.authenticate(cookie), null);
});

test('OIDC bounded pending logins expire, logout cancels flow and new login replaces browser flow', async t => {
  const f = fixture(t, { config: { maxPending: 1, flowTtlMs: 1000 } });
  const first = await f.begin();
  await assert.rejects(f.begin(), { code: 'login_busy' });
  const second = await f.begin(first.flowCookie);
  await assert.rejects(f.identity.completeLogin(first), { code: 'invalid_callback' });
  f.identity.logout(second.flowCookie);
  await assert.rejects(f.identity.completeLogin(second), { code: 'invalid_callback' });
  const third = await f.begin();
  f.advance(1001);
  await assert.rejects(f.identity.completeLogin(third), { code: 'invalid_callback' });
  await f.begin();
});

test('OIDC concurrent callback cannot duplicate exchange; logout fences in-flight login', async t => {
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { exchange: async () => { entered(); await wait; } });
  const start = await f.begin(), completing = f.identity.completeLogin(start);
  await ready;
  await assert.rejects(f.identity.completeLogin(start), { code: 'invalid_callback' });
  f.identity.logout(start.flowCookie);
  release();
  await assert.rejects(completing, { code: 'login_expired' });
  assert.equal(f.exchanges, 1);
});

test('OIDC discovery rejects mismatched issuer and unsupported secret-bearing clients', async t => {
  for (const metadata of [
    { issuer: 'https://wrong.example.test' },
    { token_endpoint_auth_methods_supported: ['client_secret_basic'] },
    { code_challenge_methods_supported: ['plain'] },
    { jwks_uri: 'http://127.0.0.1/keys' },
    { authorization_endpoint: 'https://user:secret@id.example.test/authorize' },
    { authorization_endpoint: 'https://127.0.0.1/authorize' },
  ]) {
    const f = fixture(t, { metadata });
    await assert.rejects(f.begin(), IdentityError);
    assert.equal(f.exchanges, 0);
  }
});

test('OIDC denied consent consumes the flow without exposing provider error text', async t => {
  const f = fixture(t), start = await f.begin();
  const url = new URL(start.callbackUrl);
  url.searchParams.delete('code');
  url.searchParams.set('error', 'access_denied');
  url.searchParams.set('error_description', 'PROVIDER_CANARY_REFRESH_TOKEN');
  await assert.rejects(f.identity.completeLogin({ ...start, callbackUrl: url.href }), error => {
    assert.equal(error.code, 'sign_in_failed');
    assert.doesNotMatch(error.stack, /PROVIDER_CANARY/);
    return true;
  });
  await assert.rejects(f.identity.completeLogin(start), { code: 'invalid_callback' });
  assert.equal(f.exchanges, 0);
});

test('OIDC concurrent callback rejection does not cancel the legitimate in-flight exchange', async t => {
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { exchange: async () => { entered(); await wait; } });
  const start = await f.begin(), completing = f.identity.completeLogin(start);
  await ready;
  await assert.rejects(f.identity.completeLogin(start), { code: 'invalid_callback' });
  release();
  const result = await completing;
  assert.equal(f.exchanges, 1);
  assert.deepEqual(f.identity.authenticate(cookieHeader(result.setCookies[0])), result.session);
});

test('OIDC close prevents a late network response creating a replacement session', async t => {
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { exchange: async () => { entered(); await wait; } });
  const start = await f.begin(), completing = f.identity.completeLogin(start);
  await ready;
  f.identity.close();
  release();
  await assert.rejects(completing, { code: 'identity_closed' });
});

test('OIDC refuses redirect and oversized provider responses', async t => {
  for (const response of [
    new Response(null, { status: 302, headers: { location: 'https://attacker.example.test' } }),
    json({ untrusted: 'x'.repeat(256_001) }),
  ]) {
    const f = fixture(t, { config: { fetch: async () => response } });
    await assert.rejects(f.begin(), IdentityError);
  }
});

test('OIDC capacity limits sessions and close invalidates each connector binding', async t => {
  const f = fixture(t, { config: { maxSessions: 1 } });
  const first = await f.identity.completeLogin(await f.begin());
  await assert.rejects(f.identity.completeLogin(await f.begin()), { code: 'session_limit' });
  f.identity.close();
  assert.deepEqual(f.ended, [first.session.id]);
});

test('OIDC rejects insecure non-loopback callback and permits explicit local development cookies', () => {
  const base = { issuer, clientId, allowedSubject: 'operator-123' };
  assert.throws(() => createOidcIdentity({ ...base, redirectUri: 'http://bots.example.test/auth/callback', secureCookies: false }), IdentityError);
  assert.throws(() => createOidcIdentity({ ...base, redirectUri, secureCookies: false }), IdentityError);
  assert.throws(() => createOidcIdentity({ ...base, redirectUri, sessionTtlMs: Infinity }), IdentityError);
  const local = createOidcIdentity({ ...base, redirectUri: 'http://127.0.0.1:4320/auth/callback', secureCookies: false });
  assert.equal(local.sessionCookieName, 'render_bots_oidc');
  local.close();
});

test('OIDC multiuser resolver receives only verified identity and sessions snapshot bounded membership fields', async t => {
  const calls=[],membership={userId:'user-a',workspaceId:'workspace-a',authorizationVersion:3,accessToken:'RESOLVER_SECRET',email:'untrusted@example.test'};
  const f=fixture(t,{claims:{sub:'another-member'},config:{allowedSubject:undefined,authorizeIdentity:async input=>{calls.push(input);return membership;}}});
  const result=await f.identity.completeLogin(await f.begin());
  assert.deepEqual(calls,[{issuer,subject:'another-member'}]);
  assert.deepEqual(Object.keys(result.session).sort(),['authorizationVersion','expiresAt','id','issuer','subject','userId','workspaceId']);
  assert.equal(result.session.userId,'user-a');assert.equal(result.session.workspaceId,'workspace-a');assert.equal(result.session.authorizationVersion,3);
  membership.authorizationVersion=9;membership.workspaceId='different-workspace';
  const cookie=cookieHeader(result.setCookies[0]);assert.equal(f.identity.authenticate(cookie).authorizationVersion,3);assert.equal(f.identity.authenticate(cookie).workspaceId,'workspace-a');
  const snapshot=f.identity.authenticate(cookie);snapshot.authorizationVersion=100;assert.equal(f.identity.authenticate(cookie).authorizationVersion,3);
  assert.doesNotMatch(JSON.stringify(result),/RESOLVER_SECRET|email|PROVIDER_CANARY/);
});

test('OIDC never calls the membership resolver for unverified claims or forged tokens', async t => {
  for(const options of [{jwt:{privateKey:otherPair.privateKey}},{claims:{iss:'https://wrong.example.test'}},{claims:{nonce:'wrong'}},{claims:{iat:Math.floor(Date.now()/1000)+3600}}]){
    let calls=0;const f=fixture(t,{...options,config:{allowedSubject:undefined,authorizeIdentity:async()=>{calls++;return {userId:'u',workspaceId:'w',authorizationVersion:0};}}});
    await assert.rejects(f.identity.completeLogin(await f.begin()),IdentityError);assert.equal(calls,0);
  }
});

test('OIDC membership denial, malformed context and resolver exceptions are sanitized and consume the login', async t => {
  const base={userId:'u',workspaceId:'w',authorizationVersion:1};
  for(const value of [null,false,{}, {...base,userId:''},{...base,workspaceId:'  '},{...base,userId:'u\0x'},{...base,authorizationVersion:-1},{...base,authorizationVersion:'1'},{...base,authorizationVersion:1.5},{...base,authorizationVersion:Infinity},{...base,workspaceId:'x'.repeat(1025)},'throws','identity-error']){
    const f=fixture(t,{config:{allowedSubject:undefined,authorizeIdentity:async()=>{if(value==='throws')throw new Error('RESOLVER_SECRET');if(value==='identity-error')throw new IdentityError('secret','RESOLVER_SECRET');return value;}}}),start=await f.begin();
    await assert.rejects(f.identity.completeLogin(start),error=>{assert.equal(error.code,'operator_denied');assert.equal(error.cause,undefined);assert.doesNotMatch(error.stack,/RESOLVER_SECRET|PROVIDER_CANARY/);return true;});
    await assert.rejects(f.identity.completeLogin(start),{code:'invalid_callback'});assert.equal(f.exchanges,1);
  }
});

test('OIDC membership resolution cannot issue sessions after logout, expiry or close', async t => {
  for(const mode of ['logout','expiry','close']){
    let entered,release;const ready=new Promise(resolve=>{entered=resolve;}),wait=new Promise(resolve=>{release=resolve;});
    const f=fixture(t,{config:{allowedSubject:undefined,flowTtlMs:1000,authorizeIdentity:async()=>{entered();await wait;return {userId:'u',workspaceId:'w',authorizationVersion:1};}}});
    const start=await f.begin(),completing=f.identity.completeLogin(start);await ready;
    if(mode==='logout')f.identity.logout(start.flowCookie);if(mode==='expiry')f.advance(1001);if(mode==='close')f.identity.close();release();
    await assert.rejects(completing,{code:mode==='close'?'identity_closed':'login_expired'});assert.equal(f.ended.length,0);
  }
});

test('OIDC revokeUser synchronously invalidates all that user sessions and leaves other users intact', async t => {
  let userId='user-a';const f=fixture(t,{config:{authorizeIdentity:async()=>({userId,workspaceId:'workspace',authorizationVersion:2})}});
  const first=await f.identity.completeLogin(await f.begin()),second=await f.identity.completeLogin(await f.begin());
  userId='user-b';const other=await f.identity.completeLogin(await f.begin());
  assert.equal(f.identity.revokeUser('user-a'),2);
  for(const result of [first,second])assert.equal(f.identity.authenticate(cookieHeader(result.setCookies[0])),null);
  assert.deepEqual(f.ended,[first.session.id,second.session.id]);assert.deepEqual(f.identity.authenticate(cookieHeader(other.setCookies[0])),other.session);
  assert.equal(f.identity.revokeUser('user-a'),0);assert.equal(f.identity.revokeUser('unknown'),0);
  assert.throws(()=>f.identity.revokeUser(undefined),{code:'invalid_user'});
});

test('OIDC revokeUser clears every matching session even if connector cleanup throws', async t => {
  const ended=[];const f=fixture(t,{config:{authorizeIdentity:async()=>({userId:'u',workspaceId:'w',authorizationVersion:1}),onSessionEnd:id=>{ended.push(id);throw new Error('CLEANUP_SECRET');}}});
  const first=await f.identity.completeLogin(await f.begin()),second=await f.identity.completeLogin(await f.begin());
  assert.throws(()=>f.identity.revokeUser('u'),error=>{assert.equal(error.code,'session_cleanup_failed');assert.doesNotMatch(error.stack,/CLEANUP_SECRET/);return true;});
  assert.equal(ended.length,2);assert.equal(f.identity.authenticate(cookieHeader(first.setCookies[0])),null);assert.equal(f.identity.authenticate(cookieHeader(second.setCookies[0])),null);
});

test('OIDC requires legacy subject or an explicit trusted resolver, never implicit registration',()=>{
  for(const authorizeIdentity of [undefined,null,'resolver',true])assert.throws(()=>createOidcIdentity({issuer,clientId,redirectUri,authorizeIdentity}),{code:'invalid_config'});
  const identity=createOidcIdentity({issuer,clientId,redirectUri,authorizeIdentity:async()=>null});identity.close();
});

test('one user cannot consume other users sign-in capacity',async t=>{
 let userId='a';const f=fixture(t,{config:{maxSessions:8,maxSessionsPerUser:2,authorizeIdentity:async()=>({userId,workspaceId:'workspace-'+userId,authorizationVersion:1})}});
 await f.identity.completeLogin(await f.begin());await f.identity.completeLogin(await f.begin());
 await assert.rejects(f.identity.completeLogin(await f.begin()),{code:'session_limit'});
 userId='b';const result=await f.identity.completeLogin(await f.begin());assert.equal(result.session.userId,'b');
});

test('confidential OIDC uses basic authentication only at token exchange and never falls back to public mode', async t=>{
 const config={clientSecret:'local-test-only'};
 const f=fixture(t,{config,metadata:{token_endpoint_auth_methods_supported:['client_secret_basic']}});
 const start=await f.begin();
 assert.doesNotMatch(start.authorizationUrl,/local-test-only/);
 const login=await f.identity.completeLogin(start);
 assert.equal(login.session.subject,'operator-123');
 assert.doesNotMatch(JSON.stringify(login),/local-test-only/);
 await assert.rejects(fixture(t,{config}).begin(),{code:'unsupported_auth'});
});
