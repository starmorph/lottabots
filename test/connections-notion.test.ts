import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { NotionClient } from '../src/connections/notion.ts';
import { NOTION_DEFINITION, NOTION_ENDPOINT } from '../src/connections/notion-tools.ts';
import { validateManifest } from '../src/connections/registry.ts';
import { record } from '../shared/contracts/validation.ts';
import type { ConnectionFetch } from '../src/connections/types.ts';
import type { VaultCipher } from '../src/vault/cipher.ts';
import { testCipher } from './helpers/connection-persistence.ts';

const token = 'ntn_NOTION_SECRET_CANARY';
const page = 'e9e4f41d-b330-4137-b70d-11641c1ed9a2';
const identity = { object: 'user', id: page, type: 'bot', bot: { owner: { type: 'workspace', workspace: true } } };
const session = { sessionId: 'operator', sessionExpiresAt: 61000 };
const create = { pluginId: 'notion', definitionId: NOTION_DEFINITION, authProfile: 'api-key', trusted: true };

async function fixture(t: { after: (fn: () => Promise<void>) => void }, cipher: VaultCipher | null = testCipher()) {
  const database = process.env.TEST_DATABASE_URL;
  assert.ok(database, 'Use the isolated test database');
  const schema = 'notion_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: database });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(database, { schema });
  const calls: { url: string; method: string; body: unknown }[] = [];
  let failWrite = false, now = 1000;
  const fetch: ConnectionFetch = async (url, init = {}) => {
    assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${token}`);
    assert.equal(new Headers(init.headers).get('Notion-Version'), '2026-03-11');
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) as unknown : undefined });
    if (String(url).endsWith('/users/me')) return Response.json(identity);
    if (failWrite && init.method === 'POST') throw new Error(token);
    return Response.json({ object: 'list', results: [], has_more: false, next_cursor: null, preview: token });
  };
  const services: ConnectionService[] = [];
  const start = async () => {
    const service = await new ConnectionService({ repository: new ConnectionRepository(store), redirectUri: 'https://bots.example/api/connections/callback', fetch, credentialCipher: cipher, now: () => now }).init();
    services.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of services) service.close();
    await store.close();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  const service = await start();
  await service.install('notion');
  return { store, service, start, calls, setFail: () => { failWrite = true; }, expireBrowser: () => { now = 100000; } };
}

test('Notion integration tokens cannot target other endpoints or custom adapters', () => {
  for (const overrides of [{ endpoint: 'https://example.com/v1/' }, { adapter: 'custom' }, { transport: 'mcp' }, { id: 'notion' }])
    assert.throws(() => validateManifest({ id: 'notion', name: 'Notion', version: '1', connections: [{ id: NOTION_DEFINITION, transport: 'api', adapter: NOTION_DEFINITION, endpoint: NOTION_ENDPOINT, authProfiles: ['api-key'], ...overrides }] }), { code: 'unsupported_auth' });
});

test('Notion checks workspace bot identity and rejects user-scoped tokens', async () => {
  for (const user of [{ object: 'user', type: 'person' }, { ...identity, bot: { owner: { type: 'user' } } }]) {
    const client = new NotionClient({ endpoint: NOTION_ENDPOINT, accessToken: token, fetch: async () => Response.json(user) });
    await assert.rejects(client.listTools(), { code: 'unsupported_auth' });
  }
});

test('Notion API routes validate IDs, paginate explicitly, and never follow redirects or retry', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  let rejected = false;
  const client = new NotionClient({ endpoint: NOTION_ENDPOINT, accessToken: token, fetch: async (url, init) => {
    calls.push({ url: String(url), init });
    return rejected ? new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }) : Response.json({ object: 'list', results: [], has_more: true, next_cursor: 'next' });
  } });
  for (const id of ['../users', 'https://evil.example/', page + '?extra=1'])
    await assert.rejects(client.callTool('notion_retrieve_page', { page_id: id }), { code: 'invalid_arguments' });
  await assert.rejects(client.callTool('notion_search', { endpoint: 'https://evil.example' }), { code: 'invalid_arguments' });
  await assert.rejects(client.callTool('arbitrary_http', {}), { code: 'forbidden' });
  assert.equal(calls.length, 0);
  const result = await client.callTool('notion_list_block_children', { block_id: page, page_size: 10, start_cursor: 'cursor&value' });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).searchParams.get('start_cursor'), 'cursor&value');
  assert.equal(calls[0].init?.redirect, 'error');
  assert.equal(record(result.structuredContent).next_cursor, 'next');
  await client.callTool('notion_query_data_source', { data_source_id: page, filter: { property: 'Status', status: { equals: 'Draft' } } });
  assert.equal(calls[1].url, NOTION_ENDPOINT + `data_sources/${page}/query`);
  assert.equal(record(JSON.parse(String(calls[1].init?.body)) as unknown).data_source_id, undefined);
  rejected = true;
  await assert.rejects(client.callTool('notion_create_comment', { parent: { page_id: page }, rich_text: [{ text: { content: 'Review' } }] }), { code: 'tool_error' });
  assert.equal(calls.length, 3);
  client.close();
  await assert.rejects(client.callTool('notion_search', {}), { code: 'reconnect_required' });
});

test('Notion team setup requires encrypted storage before accepting a credential', async t => {
  const f = await fixture(t, null);
  const plugin = (await f.service.state()).plugins.find(p => p.id === 'notion');
  assert.equal(plugin?.connections.find(d => d.id === NOTION_DEFINITION)?.availability, 'setup_required');
  await assert.rejects(f.service.create(create), { code: 'setup_required' });
  assert.equal(f.calls.length, 0);
});

test('Notion team credentials persist encrypted, preserve grants after replacement, and disconnect deletes access', async t => {
  const f = await fixture(t);
  const connection = await f.service.create(create);
  for (const apiKey of ['', 'bad key', 'bad\nkey'])
    await assert.rejects(f.service.connect(connection.id, { ...session, apiKey }), { code: 'invalid_credentials' });
  await f.service.connect(connection.id, { ...session, apiKey: token });
  assert.equal(f.calls.length, 1);
  const state = await f.service.state();
  assert.equal(state.connections[0].unattended, true);
  assert.equal(state.connections[0].status, 'connected');
  assert.deepEqual(await f.service.toolsForBot('scout'), []);
  const execute = (service: ConnectionService, callId: string, toolName = 'notion_search', args: unknown = {}) => service.execute({ connectionId: connection.id, botId: 'scout', taskId: 'task', callId, toolName, args, authorize: async () => {} });
  await assert.rejects(execute(f.service, 'denied'), { code: 'forbidden' });
  await assert.rejects(f.service.grant(connection.id, { botId: 'scout', tools: ['notion_create_comment'] }), { code: 'invalid_grant' });
  await f.service.grant(connection.id, { botId: 'scout', tools: ['notion_search'] });
  f.service.clearSession(session.sessionId);
  f.expireBrowser();
  f.service.close();
  const next = await f.start();
  const result = await execute(next, 'read');
  assert.match(JSON.stringify(result), /redacted/);
  assert.deepEqual(await execute(next, 'read'), result);
  assert.equal(f.calls.length, 2); // No OAuth or action replay during restoration.
  await next.grant(connection.id, { botId: 'scout', tools: [] });
  await assert.rejects(execute(next, 'read'), { code: 'forbidden' });
  await next.grant(connection.id, { botId: 'scout', tools: ['notion_create_comment'], allowWrites: true });
  f.setFail();
  const args = { parent: { page_id: page }, rich_text: [{ text: { content: 'Review' } }] };
  await assert.rejects(execute(next, 'uncertain', 'notion_create_comment', args), { code: 'outcome_unknown' });
  await assert.rejects(execute(next, 'uncertain', 'notion_create_comment', args), { code: 'outcome_unknown' });
  assert.equal(f.calls.length, 3);
  const rows = await f.store.query('SELECT ciphertext FROM connection_oauth_credentials');
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify({ rows, state, result, operations: await f.store.query('SELECT result FROM connector_operations') }).includes(token));
  await next.disconnect(connection.id);
  assert.deepEqual(await f.store.query('SELECT * FROM connection_oauth_credentials'), []);
  await assert.rejects(execute(next, 'after-disconnect'), { code: 'reconnect_required' });
  next.close();
  const last = await f.start();
  assert.equal((await last.state()).connections[0].status, 'not_connected');
});

test('vault failure never leaves a Notion token usable in memory', async t => {
  const f = await fixture(t, { seal: async () => { throw new Error(token); }, open: async () => { throw new Error('unused'); } });
  const connection = await f.service.create(create);
  await assert.rejects(f.service.connect(connection.id, { ...session, apiKey: token }), { code: 'credential_storage_unavailable' });
  assert.equal((await f.service.state()).connections[0].unattended, false);
  await assert.rejects(f.service.check(connection.id), { code: 'reconnect_required' });
  assert.deepEqual(await f.store.query('SELECT * FROM connection_oauth_credentials'), []);
  assert.ok(!JSON.stringify(await f.service.state()).includes(token));
});

test('disconnect during token encryption cannot restore the connection', async t => {
  const cipher = testCipher();
  let service: ConnectionService, id: string;
  const f = await fixture(t, { ...cipher, seal: async (value, context) => {
    await service.disconnect(id);
    return cipher.seal(value, context);
  } });
  service = f.service;
  id = (await service.create(create)).id;
  await assert.rejects(service.connect(id, { ...session, apiKey: token }), { code: 'reconnect_required' });
  assert.deepEqual(await f.store.query('SELECT * FROM connection_oauth_credentials'), []);
  await assert.rejects(service.check(id), { code: 'reconnect_required' });
});

test('Notion rechecks grants after adapter validation and before initiating a write', async t => {
  const f = await fixture(t);
  const connection = await f.service.create(create);
  await f.service.connect(connection.id, { ...session, apiKey: token });
  await f.service.grant(connection.id, { botId: 'scout', tools: ['notion_create_comment'], allowWrites: true });
  let dispatches = 0;
  await assert.rejects(f.service.execute({
    connectionId: connection.id, botId: 'scout', taskId: 'task', callId: 'revoked-before-send',
    toolName: 'notion_create_comment', args: { parent: { page_id: page }, rich_text: [{ text: { content: 'Review' } }] },
    authorize: async () => {},
    dispatch: async fn => {
      if (++dispatches === 2) await f.service.grant(connection.id, { botId: 'scout', tools: [] });
      return fn();
    },
  }), { code: 'forbidden' }, 'nothing reached Notion, so the failure is certain rather than unconfirmed');
  assert.equal(dispatches, 2);
  assert.equal(f.calls.length, 1); // Identity check only; no write reached Notion.
});

test('logout during initial Notion token encryption cancels setup', async t => {
  const cipher = testCipher();
  let service: ConnectionService;
  const f = await fixture(t, { ...cipher, seal: async (value, context) => {
    service.clearSession(session.sessionId);
    return cipher.seal(value, context);
  } });
  service = f.service;
  const connection = await service.create(create);
  await assert.rejects(service.connect(connection.id, { ...session, apiKey: token }), { code: 'reconnect_required' });
  assert.deepEqual(await f.store.query('SELECT * FROM connection_oauth_credentials'), []);
  await assert.rejects(service.check(connection.id), { code: 'reconnect_required' });
});

test('a Notion answer too large to read says how to ask for less and keeps its status', async () => {
  // Production: querying the Content DB returned a page of rows over the limit,
  // and the only message anyone saw was that the outcome could not be confirmed.
  const rows = Array.from({ length: 100 }, (_, index) => ({ object: 'page', id: String(index), properties: { Notes: 'x'.repeat(5_000) } }));
  const client = new NotionClient({ endpoint: NOTION_ENDPOINT, accessToken: token, fetch: async () => Response.json({ object: 'list', results: rows }) });
  await assert.rejects(client.callTool('notion_query_data_source', { data_source_id: randomUUID() }), (error: { code?: string; httpStatus?: number; message: string }) => {
    assert.equal(error.code, 'response_too_large');
    assert.equal(error.httpStatus, 200);
    assert.match(error.message, /larger than 400 KB.*page_size.*next_cursor/);
    return true;
  });
});
