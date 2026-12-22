import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelCredentials, modelAuthConfigured, validateModelAuthConfig } from '../src/providers/credentials.ts';
import { createAnthropicMessagesClient } from '../src/providers/anthropic.ts';

const env = () => ({ RENDER: 'true', MODEL_AUTH_MODE: 'workload-identity',
  ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_fake', ANTHROPIC_ORGANIZATION_ID: 'fake-org',
  ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_fake', ANTHROPIC_WORKSPACE_ID: 'wrkspc_fake',
  ANTHROPIC_IDENTITY_TOKEN_FILE: '/fake/projected/token' });
const token = (value = 'fake-bearer', lifetime = 300) => Response.json({ access_token: value, token_type: 'Bearer', expires_in: lifetime });

test('configuration is fail-closed on hosted deployments and partial federation', () => {
  assert.equal(modelAuthConfigured({ ANTHROPIC_API_KEY: 'local-key' }), true);
  assert.equal(modelAuthConfigured({}), false);
  assert.equal(modelAuthConfigured({ RENDER: 'true', ANTHROPIC_API_KEY: 'local-key' }), false);
  assert.throws(() => validateModelAuthConfig({ ...env(), MODEL_AUTH_MODE: 'api-key', ANTHROPIC_API_KEY: 'key' }), /fallback/);
  assert.equal(modelAuthConfigured({ ANTHROPIC_API_KEY: 'key', ANTHROPIC_FEDERATION_RULE_ID: '' }), false);
  assert.equal(modelAuthConfigured({ ...env(), ANTHROPIC_IDENTITY_TOKEN: 'inline-secret' }), false);
  assert.equal(modelAuthConfigured({ ...env(), ANTHROPIC_PROFILE: 'disk-cache' }), false);
  assert.equal(modelAuthConfigured({ ...env(), MODEL_PROVIDER: 'unknown' }), false);
  assert.equal(modelAuthConfigured({ ...env(), MODEL_AUTH_MODE: 'typo' }), false);
  assert.equal(modelAuthConfigured(env()), true);
});

test('local legacy credentials use only x-api-key', async () => {
  const auth = createModelCredentials({ env: { ANTHROPIC_API_KEY: 'fake-local-key' }, fetch: () => assert.fail('No exchange') });
  assert.deepEqual(await auth.getHeaders(), { 'x-api-key': 'fake-local-key' });
});

test('dependency injection cannot override the validated hosted auth mode', async () => {
  const auth = createModelCredentials({ env: { ...env(), ANTHROPIC_API_KEY: 'ignored' }, mode: 'api-key',
    readToken: async () => 'fake.jwt', fetch: async () => token() });
  assert.deepEqual(await auth.getHeaders(), { Authorization: 'Bearer fake-bearer' });
});

test('WIF exchange matches protocol and coalesces concurrent calls without static-key fallback', async () => {
  let exchanges = 0, reads = 0;
  const auth = createModelCredentials({ env: { ...env(), ANTHROPIC_API_KEY: 'ignored-key' }, readToken: async path => {
    reads++; assert.equal(path, '/fake/projected/token'); return 'fake.jwt.assertion';
  }, fetch: async (url, init) => {
    exchanges++; assert.equal(url, 'https://api.anthropic.com/v1/oauth/token');
    assert.equal(init.redirect, 'error'); assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, { 'Content-Type': 'application/json', Accept: 'application/json' });
    assert.deepEqual(JSON.parse(init.body), { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: 'fake.jwt.assertion', federation_rule_id: 'fdrl_fake', organization_id: 'fake-org',
      service_account_id: 'svac_fake', workspace_id: 'wrkspc_fake' });
    return token();
  }});
  const values = await Promise.all(Array.from({ length: 12 }, () => auth.getHeaders()));
  assert.equal(exchanges, 1); assert.equal(reads, 1);
  for (const headers of values) assert.deepEqual(headers, { Authorization: 'Bearer fake-bearer' });
  await auth.getHeaders(); assert.equal(exchanges, 1);
});

test('expiry reopens the platform file after atomic rotation, retaining no disk cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bots-fake-wif-'));
  try {
    const path = join(dir, 'token');
    await writeFile(path, 'first.fake.jwt\n');
    let clock = 0, exchanges = 0;
    const auth = createModelCredentials({ env: { ...env(), ANTHROPIC_IDENTITY_TOKEN_FILE: path }, now: () => clock,
      fetch: async (_url, init) => { exchanges++; return token(JSON.parse(init.body).assertion); } });
    assert.equal((await auth.getHeaders()).Authorization, 'Bearer first.fake.jwt');
    await writeFile(join(dir, 'replacement'), 'rotated.fake.jwt\n');
    await rename(join(dir, 'replacement'), path);
    clock = 269_999;
    assert.equal((await auth.getHeaders()).Authorization, 'Bearer first.fake.jwt');
    clock = 270_000;
    assert.equal((await auth.getHeaders()).Authorization, 'Bearer rotated.fake.jwt');
    assert.equal(exchanges, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('failed refresh cannot reuse stale credentials or expose upstream secrets', async () => {
  let clock = 0, exchanges = 0;
  const auth = createModelCredentials({ env: env(), now: () => clock, readToken: async () => 'fake.secret.jwt',
    fetch: async () => { if (++exchanges === 1) return token(); throw new Error('SECRET upstream body'); } });
  await auth.getHeaders(); clock = 300_000;
  await assert.rejects(auth.getHeaders(), error => {
    assert.match(error.message, /exchange failed/); assert.doesNotMatch(error.stack, /SECRET|fake.secret|projected/);
    assert.equal(error.cause, undefined); return true;
  });
  assert.equal(exchanges, 2);
});

test('invalid token responses and identity file errors fail safely without retries', async () => {
  for (const response of [() => new Response('echo SECRET', { status: 403 }),
    () => Response.json({ access_token: 'SECRET', token_type: 'Bearer', expires_in: 0 }),
    () => Response.json({ access_token: 'SECRET\r\nheader', token_type: 'Bearer', expires_in: 100 }),
    () => Response.json({ access_token: 'SECRET', token_type: 'Basic', expires_in: 100 }),
    () => new Response('SECRET'), () => new Response('x'.repeat(65537))]) {
    let calls = 0;
    const auth = createModelCredentials({ env: env(), readToken: async () => 'fake.jwt', fetch: async () => { calls++; return response(); } });
    await assert.rejects(auth.getHeaders(), error => /exchange failed/.test(error.message) && !/SECRET/.test(error.stack));
    assert.equal(calls, 1);
  }
  const auth = createModelCredentials({ env: env(), readToken: async () => { throw new Error('SECRET path'); }, fetch: () => assert.fail('No exchange') });
  await assert.rejects(auth.getHeaders(), error => /exchange failed/.test(error.message) && !/SECRET/.test(error.stack));
});

test('messages transport preserves media and tools and uses bearer without x-api-key', async () => {
  const body = { model: 'test-model', system: 'prompt', max_tokens: 4096,
    tools: [{ type: 'computer_20251124', name: 'computer' }], messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'fake-image' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'fake-pdf' } },
      { type: 'tool_result', tool_use_id: 'tool-1', content: 'connector result' },
    ] }] };
  const expected = { content: [{ type: 'tool_use', id: 'tool-2', name: 'computer', input: { action: 'screenshot' } }] };
  const client = createAnthropicMessagesClient({ credentials: { getHeaders: async () => ({ Authorization: 'Bearer fake-token' }) },
    fetch: async (url, init) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages'); assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer fake-token'); assert.equal(init.headers['x-api-key'], undefined);
      assert.equal(init.headers['anthropic-beta'], 'computer-use-2025-11-24');
      assert.deepEqual(JSON.parse(init.body), body); return Response.json(expected);
    } });
  assert.deepEqual(await client(body), expected);
});

test('401 invalidates only for a later independent request, never replaying a model call', async () => {
  let exchanges = 0, messages = 0;
  const auth = createModelCredentials({ env: env(), readToken: async () => 'fake.jwt', fetch: async () => token(`fake-${++exchanges}`) });
  const client = createAnthropicMessagesClient({ credentials: auth, fetch: async () => {
    messages++; return messages === 1 ? new Response('SECRET', { status: 401 }) : Response.json({ content: [] });
  } });
  await assert.rejects(client({}), /HTTP 401/); assert.equal(messages, 1); assert.equal(exchanges, 1);
  await client({}); assert.equal(messages, 2); assert.equal(exchanges, 2);
});

test('uncertain model failures are redacted and never retried', async () => {
  let calls = 0;
  const client = createAnthropicMessagesClient({ credentials: { getHeaders: async () => ({ Authorization: 'Bearer SECRET' }) },
    fetch: async () => { calls++; throw new Error('SECRET'); } });
  await assert.rejects(client({}), error => /outcome may be unknown/.test(error.message) && !/SECRET/.test(error.stack));
  assert.equal(calls, 1);
});

test('invalidation during exchange prevents an in-flight token from repopulating the cache', async () => {
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const auth = createModelCredentials({ env: env(), readToken: async () => 'fake.jwt', fetch: async () => response });
  const request = auth.getHeaders();
  auth.invalidate();
  release(token());
  await assert.rejects(request, /exchange failed/);
});

test('exchange latency consumes token lifetime and oversized source files are rejected', async () => {
  let clock = 0;
  const auth = createModelCredentials({ env: env(), now: () => clock, readToken: async () => 'fake.jwt',
    fetch: async () => { clock = 1000; return token('fake-token', 1); } });
  await assert.rejects(auth.getHeaders(), /exchange failed/);
  const dir = await mkdtemp(join(tmpdir(), 'bots-fake-wif-limit-'));
  try {
    const path = join(dir, 'token'); await writeFile(path, 'x'.repeat(65537));
    const oversized = createModelCredentials({ env: { ...env(), ANTHROPIC_IDENTITY_TOKEN_FILE: path }, fetch: () => assert.fail('No exchange') });
    await assert.rejects(oversized.getHeaders(), /exchange failed/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
