import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { CodexPluginAuth } from '../src/agent-plugins/codex-auth.ts';
import type { CodexMcpTransport } from '../src/agent-plugins/codex-client.ts';

test('delegated Figma uses bot ownership, explicit write grants, durable receipts and logout cleanup', async t => {
  const database = process.env.TEST_DATABASE_URL;
  assert.ok(database);
  const schema = 'plugin_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: database });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  let store: Store | undefined, service: ConnectionService | undefined;
  t.after(async () => {
    service?.close();
    try { await store?.close(); }
    finally { try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); } }
  });
  store = await Store.open(database, { schema });
  await initializeLegacyStarterFixture(store);
  const bot = await store.createBot({ name: 'Plugin test' }, randomUUID());
  const other = await store.createBot({ name: 'Other bot' }, randomUUID());
  let closed = false, calls = 0, callbacks = 0;
  const callback = 'https://bots.example/api/connections/callback';
  const transport: CodexMcpTransport = {
    async request(method) {
      if (method === 'mcpServer/oauth/login') return { authorizationUrl: 'https://www.figma.com/oauth/mcp?state=expected-plugin-state&redirect_uri=http%3A%2F%2F127.0.0.1%3A41986%2Fcallback' };
      if (method === 'thread/start') return { thread: { id: 'thread' } };
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'figma', authStatus: 'oAuth', tools: {
        get_metadata: { inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        use_figma: { inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      } }] };
      assert.equal(method, 'mcpServer/tool/call');
      calls++;
      return { content: [{ type: 'text', text: 'Frame updated' }] };
    },
    async forwardCallback() { callbacks++; },
    async loginCompleted() { return true; },
    close() { closed = true; },
    isAlive: () => !closed,
  };
  const repository = new ConnectionRepository(store);
  service = await new ConnectionService({ repository, redirectUri: callback, codexAuth: new CodexPluginAuth(async id => { assert.equal(id, bot.id); return transport; }, callback) }).init();
  await service.install('figma');
  const connection = await service.create({ pluginId: 'figma', definitionId: 'figma-codex', botId: bot.id, trusted: true, authProfile: 'oauth' });
  assert.equal((await repository.connection(connection.id)).botId, bot.id);
  const session = { sessionId: 'operator', sessionExpiresAt: Date.now() + 60_000 };
  const started = await service.connect(connection.id, session);
  assert.ok('relayUrl' in started);
  const returned = `${callback}?state=expected-plugin-state&code=CANARY_CODE&iss=https%3A%2F%2Fapi.figma.com`;
  const connected = await service.complete({ ...session, callbackUrl: returned });
  assert.equal(connected.status, 'connected');
  assert.equal(callbacks, 1);
  assert.deepEqual(await service.toolsForBot(bot.id), []);
  await assert.rejects(service.grant(connection.id, { botId: other.id, tools: ['get_metadata'] }), { code: 'forbidden' });
  await service.grant(connection.id, { botId: bot.id, tools: ['get_metadata'] });
  const execute = (callId: string, toolName: string, botId = bot.id) => service!.execute({ taskId: 'task', callId, botId, connectionId: connection.id, toolName, args: {}, authorize: async () => {} });
  await assert.rejects(execute('write-denied', 'use_figma'), { code: 'forbidden' });
  await service.grant(connection.id, { botId: bot.id, tools: ['use_figma'], allowWrites: true });
  const result = await execute('write', 'use_figma');
  assert.deepEqual(await execute('write', 'use_figma'), result);
  assert.equal(calls, 1, 'receipt delivery must not repeat the canvas edit');
  await repository.grant(connection.id, other.id, { tools: ['use_figma'], allowWrites: true });
  await assert.rejects(execute('other-bot', 'use_figma', other.id), { code: 'forbidden' });
  service.clearSession(session.sessionId);
  assert.equal(closed, true);
  await assert.rejects(execute('after-logout', 'use_figma'), { code: 'reconnect_required' });
  assert.ok(!JSON.stringify(await service.state()).includes('CANARY_CODE'));
});
