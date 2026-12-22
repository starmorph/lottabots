import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { connectorProvider } from '../src/connections/providers.ts';
import { validateManifest } from '../src/connections/registry.ts';
import { RenderMcpClient } from '../src/connections/render.ts';
import type { ConnectionFetch, ToolMetadata } from '../src/connections/types.ts';
import { record } from '../shared/contracts/validation.ts';
const issuer = 'https://api.render.com';
const endpoint = 'https://mcp.render.com/mcp';
const callback = 'https://bots.example/api/connections/callback';
const workspaceA = 'tea-' + 'a'.repeat(20),
  workspaceB = 'tea-' + 'b'.repeat(20);

test('Render requires its own valid public client ID, never a client secret', () => {
  for (const value of [undefined, '', 'has space', 'bad\n', 'bad\0', 'x'.repeat(2049)])
    assert.equal(
      connectorProvider('render', 'render', { env: { CONNECTOR_RENDER_CLIENT_ID: value } })
        .availability,
      'setup_required',
    );
  const provider = connectorProvider('render', 'render', {
    env: {
      CONNECTOR_RENDER_CLIENT_ID: 'registered-client',
      CONNECTOR_RENDER_CLIENT_SECRET: 'IGNORED_CANARY',
    },
  });
  assert.equal(provider.availability, 'available');
  assert.equal(provider.oauth?.tokenEndpointAuthMethod, 'none');
  assert.equal(provider.oauth?.clientSecret, undefined);
  assert.equal(provider.oauth?.includeResource, true);
  assert.equal(provider.oauth?.resource, endpoint);
  assert.ok(!JSON.stringify(provider).includes('CANARY'));
});

test('Render API-key setup needs no OAuth registration and cannot target a custom endpoint', () => {
  const provider = connectorProvider('render', 'render-api-key', { env: {} });
  assert.equal(provider.availability, 'available');
  assert.equal(provider.oauth, undefined);
  for (const [id, url] of [
    ['custom', endpoint],
    ['render', 'https://other.example/mcp'],
  ])
    assert.throws(
      () =>
        validateManifest({
          id,
          name: 'Test',
          version: '1',
          connections: [
            { id: 'render-api-key', transport: 'mcp', endpoint: url, authProfiles: ['api-key'] },
          ],
        }),
      { code: 'unsupported_auth' },
    );
});

test('Render MCP has no session workspace fallback, including concurrent calls', async () => {
  const calls: unknown[] = [];
  const tool = (name: string, scoped = false): ToolMetadata => ({
    name,
    description: '',
    effect: 'read',
    inputSchema: { type: 'object', properties: scoped ? { workspaceId: { type: 'string' } } : {} },
  });
  let closed = false;
  const client = new RenderMcpClient({
    listTools: async () => [
      tool('list_workspaces'),
      tool('select_workspace', true),
      tool('get_selected_workspace'),
      tool('legacy_resource'),
      tool('list_services', true),
    ],
    callTool: async (name, args) => {
      calls.push({ name, args });
      return { content: [] };
    },
    close: () => {
      closed = true;
    },
  });
  const tools = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name),
    ['list_workspaces', 'list_services'],
  );
  assert.deepEqual(record(tools[1].inputSchema).required, ['workspaceId']);
  assert.throws(() => client.callTool('list_services', {}), { code: 'invalid_arguments' });
  assert.throws(() => client.callTool('select_workspace', { workspaceId: workspaceA }), {
    code: 'forbidden',
  });
  await Promise.all([
    client.callTool('list_services', { workspaceId: workspaceA }),
    client.callTool('list_services', { workspaceId: workspaceB }),
  ]);
  assert.deepEqual(calls, [
    { name: 'list_services', args: { workspaceId: workspaceA } },
    { name: 'list_services', args: { workspaceId: workspaceB } },
  ]);
  client.close();
  assert.ok(closed);
  assert.throws(() => client.callTool('list_services', { workspaceId: workspaceA }), {
    code: 'forbidden',
  });
  await assert.rejects(
    new RenderMcpClient({
      listTools: async () => [tool('legacy_resource')],
      callTool: async () => ({}),
    }).listTools(),
    { code: 'unsupported_transport' },
  );
});

for (const authProfile of ['oauth', 'api-key'])
  test(`Render ${authProfile}, explicit workspaces, per-bot grants and disconnect use the public connection service`, async (t) => {
    const database = process.env.TEST_DATABASE_URL;
    assert.ok(database, 'Run through npm test with the isolated test database');
    const schema = 'render_' + randomUUID().replaceAll('-', '');
    const admin = new pg.Client({ connectionString: database });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    let store: Store | undefined;
    let service: ConnectionService | undefined;
    t.after(async () => {
      service?.close();
      try {
        await store?.close();
      } finally {
        try {
          await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        } finally {
          await admin.end();
        }
      }
    });
    store = await Store.open(database, { schema });
  await initializeLegacyStarterFixture(store);
    const calls: string[] = [];
    let now = Date.now(),
      revoked = false;
    let registrations = 0,
      exchanges = 0,
      challenge = '';
    const fetch: ConnectionFetch = async (url, init = {}) => {
      if (url === `${issuer}/v1/oauth/token`) {
        exchanges++;
        const form = new URLSearchParams(String(init.body));
        assert.equal(form.get('resource'), endpoint);
        assert.equal(form.get('client_id'), 'public-client');
        assert.equal(form.get('client_secret'), null);
        assert.equal(
          createHash('sha256')
            .update(form.get('code_verifier') || '')
            .digest('base64url'),
          challenge,
        );
        return Response.json({
          access_token: 'RENDER_ACCESS_CANARY',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        });
      }
      assert.equal(url, endpoint);
      if (revoked) return new Response(null, { status: 401 });
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer RENDER_ACCESS_CANARY');
      const request = record(JSON.parse(String(init.body)) as unknown);
      if (request.method === 'notifications/initialized')
        return new Response(null, { status: 202 });
      let result;
      if (request.method === 'initialize')
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
      else if (request.method === 'tools/list')
        result = {
          tools: [
            {
              name: 'list_services',
              inputSchema: { type: 'object', properties: { workspaceId: { type: 'string' } } },
              annotations: { readOnlyHint: true },
            },
            {
              name: 'trigger_deploy',
              inputSchema: { type: 'object', properties: { workspaceId: { type: 'string' } } },
              annotations: { readOnlyHint: false },
            },
          ],
        };
      else {
        assert.equal(request.method, 'tools/call');
        const input = record(record(request.params).arguments);
        assert.match(String(input.workspaceId), /^tea-[ab]{20}$/);
        calls.push(String(record(request.params).name));
        result = { content: [{ type: 'text', text: 'Content RENDER_ACCESS_CANARY' }] };
      }
      return Response.json({ jsonrpc: '2.0', id: request.id, result });
    };
    const connections = (service = await new ConnectionService({
      repository: new ConnectionRepository(store),
      redirectUri: callback,
      now: () => now,
      credentialCipher:
        authProfile === 'api-key'
          ? {
              seal: async () => {
                throw new Error('API key must not be persisted');
              },
              open: async () => {
                throw new Error('API key must not be restored');
              },
            }
          : undefined,
      fetch,
      provider: (pluginId, definitionId) =>
        connectorProvider(pluginId, definitionId, {
          env: { CONNECTOR_RENDER_CLIENT_ID: 'public-client' },
        }),
    }).init());
    await connections.install('render');
    const connection = await connections.create({
      pluginId: 'render',
      definitionId: authProfile === 'api-key' ? 'render-api-key' : 'render',
      authProfile,
      trusted: true,
    });
    const session = { sessionId: 'operator', sessionExpiresAt: now + 60_000 };
    if (authProfile === 'oauth') {
      const start = await connections.connect(connection.id, session);
      assert.ok('authorizationUrl' in start && typeof start.authorizationUrl === 'string');
      const consent = new URL(start.authorizationUrl);
      assert.equal(consent.origin + consent.pathname, `${issuer}/v1/oauth/authorize`);
      assert.equal(consent.searchParams.get('resource'), endpoint);
      assert.equal(consent.searchParams.get('scope'), null);
      assert.equal(consent.searchParams.get('client_id'), 'public-client');
      assert.equal(consent.searchParams.get('code_challenge_method'), 'S256');
      challenge = consent.searchParams.get('code_challenge') || '';
      const connected = await connections.complete({
        ...session,
        callbackUrl: `${callback}?code=RENDER_CODE_CANARY&state=${consent.searchParams.get('state')}`,
      });
      assert.equal(connected.status, 'connected');
      assert.equal(registrations, 0);
      assert.equal(exchanges, 1);
    } else {
      for (const apiKey of [undefined, '', 'bad key', 'bad\nkey', 'x'.repeat(4097)])
        await assert.rejects(connections.connect(connection.id, { ...session, apiKey }), {
          code: 'invalid_credentials',
        });
      const connected = await connections.connect(connection.id, {
        ...session,
        apiKey: 'RENDER_ACCESS_CANARY',
      });
      assert.ok('status' in connected);
      assert.equal(connected.status, 'connecting'); // connect still holds its admission fence until discovery returns
      assert.equal((await connections.state()).connections[0].status, 'connected');
      assert.equal(exchanges, 0);
    }
    assert.deepEqual(await connections.toolsForBot('scout'), []);
    const execute = (callId: string, toolName = 'list_services') =>
      connections.execute({
        taskId: 'task',
        callId,
        botId: 'scout',
        connectionId: connection.id,
        toolName,
        args: { workspaceId: workspaceA },
        authorize: async () => {},
      });
    await assert.rejects(execute('denied'), { code: 'forbidden' });
    await connections.grant(connection.id, { botId: 'scout', tools: ['list_services'] });
    const base = {
      taskId: 'task',
      botId: 'scout',
      connectionId: connection.id,
      toolName: 'list_services',
      authorize: async () => {},
    };
    await assert.rejects(connections.execute({ ...base, callId: 'implicit-workspace', args: {} }), {
      code: 'invalid_arguments',
    });
    await assert.rejects(
      connections.execute({
        ...base,
        callId: 'ungranted-bot',
        botId: 'maker',
        args: { workspaceId: workspaceA },
      }),
      { code: 'forbidden' },
    );
    await assert.rejects(
      connections.execute({
        ...base,
        callId: 'session-selection',
        toolName: 'select_workspace',
        args: { workspaceId: workspaceA },
      }),
      { code: 'forbidden' },
    );
    const result = await execute('read');
    assert.match(JSON.stringify(result), /Content \[redacted\]/);
    assert.deepEqual(await execute('read'), result);
    await assert.rejects(execute('write-denied', 'trigger_deploy'), { code: 'forbidden' });
    await assert.rejects(
      connections.grant(connection.id, {
        botId: 'scout',
        tools: ['trigger_deploy'],
        allowWrites: false,
      }),
      { code: 'invalid_grant' },
    );
    await connections.grant(connection.id, {
      botId: 'scout',
      tools: ['trigger_deploy'],
      allowWrites: true,
    });
    await execute('write', 'trigger_deploy');
    assert.deepEqual(calls, ['list_services', 'trigger_deploy']);
    await connections.disconnect(connection.id);
    await assert.rejects(execute('disconnected', 'trigger_deploy'), { code: 'reconnect_required' });
    if (authProfile === 'api-key') {
      revoked = true;
      await assert.rejects(
        connections.connect(connection.id, { ...session, apiKey: 'RENDER_ACCESS_CANARY' }),
        { code: 'reconnect_required' },
      );
      revoked = false;
      await assert.rejects(connections.check(connection.id), { code: 'reconnect_required' });
      await connections.connect(connection.id, { ...session, apiKey: 'RENDER_ACCESS_CANARY' });
      now = session.sessionExpiresAt;
      assert.equal((await connections.state()).connections[0].status, 'reconnect_required');
      await assert.rejects(connections.check(connection.id), { code: 'reconnect_required' });
      session.sessionExpiresAt = now + 60000;
      assert.deepEqual(await store.query('SELECT * FROM connection_oauth_credentials'), []);
      await connections.connect(connection.id, { ...session, apiKey: 'RENDER_ACCESS_CANARY' });
      connections.clearSession(session.sessionId);
      assert.equal((await connections.state()).connections[0].status, 'reconnect_required');
      await assert.rejects(connections.check(connection.id), { code: 'reconnect_required' });
      await connections.connect(connection.id, { ...session, apiKey: 'RENDER_ACCESS_CANARY' });
      connections.close();
      service = await new ConnectionService({
        repository: new ConnectionRepository(store),
        redirectUri: callback,
        fetch,
      }).init();
      assert.equal((await service.state()).connections[0].status, 'reconnect_required');
      await assert.rejects(service.check(connection.id), { code: 'reconnect_required' });
    }
    const stored = await store.query(
      'SELECT json::text AS data FROM connections UNION ALL SELECT result::text FROM connector_operations',
    );
    assert.ok(!JSON.stringify({ state: await connections.state(), stored }).includes('CANARY'));
  });
