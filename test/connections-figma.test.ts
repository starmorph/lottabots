import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import sharp from 'sharp';
import { Store } from '../src/store.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { connectorProvider } from '../src/connections/providers.ts';
import type { ConnectionFetch } from '../src/connections/types.ts';
import { record } from '../shared/contracts/validation.ts';

const configured = {
  CONNECTOR_FIGMA_CLIENT_APPROVED: 'true',
  CONNECTOR_FIGMA_CLIENT_ID: 'figma-client',
  CONNECTOR_FIGMA_CLIENT_SECRET: 'FIGMA_SECRET_CANARY',
};
const endpoint = 'https://mcp.figma.com/mcp';
const callback = 'https://bots.example/api/connections/callback';

test('Figma setup distinguishes approval from registration without exposing credentials', () => {
  for (const flag of [undefined, 'false', 'TRUE']) {
    const status = connectorProvider('figma', 'figma', {
      env: { ...configured, CONNECTOR_FIGMA_CLIENT_APPROVED: flag },
    });
    assert.equal(status.availability, 'setup_required');
    assert.match(status.statusMessage, /approval has not been confirmed/);
    assert.equal(status.oauth, undefined);
  }
  for (const secret of ['', ' ', 'invalid\n', 'x'.repeat(4097)]) {
    const status = connectorProvider('figma', 'figma', {
      env: { ...configured, CONNECTOR_FIGMA_CLIENT_SECRET: secret },
    });
    assert.equal(status.availability, 'setup_required');
    assert.match(status.statusMessage, /client ID or secret is missing or invalid/);
    assert.equal(status.oauth, undefined);
  }
  const status = connectorProvider('figma', 'figma', { env: configured });
  assert.equal(status.availability, 'available');
  assert.ok(!JSON.stringify(status).includes('CANARY'));
});

test('Figma consent discovers design tools, confines credentials, and requires explicit read and write grants', async (t) => {
  const database = process.env.TEST_DATABASE_URL;
  assert.ok(database, 'Run through npm test with the isolated test database');
  const schema = 'figma_' + randomUUID().replaceAll('-', '');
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
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#fff' } })
    .png()
    .toBuffer();
  const calls: string[] = [];
  let exchanges = 0,
    challenge = '';
  const fetch: ConnectionFetch = async (url, init = {}) => {
    if (String(url) === 'https://api.figma.com/v1/oauth/token') {
      exchanges++;
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get('client_id'), configured.CONNECTOR_FIGMA_CLIENT_ID);
      assert.equal(form.get('client_secret'), configured.CONNECTOR_FIGMA_CLIENT_SECRET);
      assert.equal(form.get('redirect_uri'), callback);
      assert.equal(form.get('resource'), endpoint);
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.equal(
        createHash('sha256')
          .update(form.get('code_verifier') || '')
          .digest('base64url'),
        challenge,
      );
      assert.equal(init.redirect, 'error');
      return Response.json({
        access_token: 'FIGMA_ACCESS_CANARY',
        refresh_token: 'FIGMA_REFRESH_CANARY',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'mcp:connect',
        resource: endpoint,
      });
    }
    assert.equal(
      String(url),
      endpoint,
      'no dynamic registration or alternate credential destination',
    );
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer FIGMA_ACCESS_CANARY');
    assert.ok(!String(init.body).includes('CANARY'));
    const request = record(JSON.parse(String(init.body)) as unknown);
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result: unknown;
    if (request.method === 'initialize')
      result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
    else if (request.method === 'tools/list')
      result = {
        tools: [
          {
            name: 'get_design_context',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'fixture_canvas_write',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: false },
          },
        ],
      };
    else {
      assert.equal(request.method, 'tools/call');
      const params = record(request.params);
      assert.equal(typeof params.name, 'string');
      calls.push(String(params.name));
      result = {
        content: [
          { type: 'text', text: 'Frame context FIGMA_ACCESS_CANARY' },
          { type: 'image', mimeType: 'image/png', data: image.toString('base64') },
        ],
      };
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  };
  const connections = (service = await new ConnectionService({
    repository: new ConnectionRepository(store),
    redirectUri: callback,
    fetch,
    provider: (pluginId, definitionId) =>
      connectorProvider(pluginId, definitionId, { env: configured }),
  }).init());
  await connections.install('figma');
  const connection = await connections.create({
    pluginId: 'figma',
    definitionId: 'figma',
    authProfile: 'oauth',
    trusted: true,
  });
  const session = { sessionId: 'operator', sessionExpiresAt: Date.now() + 60_000 };
  const start = await connections.connect(connection.id, session);
  assert.ok('authorizationUrl' in start && typeof start.authorizationUrl === 'string');
  const consent = new URL(start.authorizationUrl);
  assert.equal(consent.origin + consent.pathname, 'https://www.figma.com/oauth/mcp');
  assert.equal(consent.searchParams.get('resource'), endpoint);
  assert.equal(consent.searchParams.get('scope'), 'mcp:connect');
  assert.equal(consent.searchParams.get('redirect_uri'), callback);
  assert.equal(consent.searchParams.get('code_challenge_method'), 'S256');
  challenge = consent.searchParams.get('code_challenge') || '';
  assert.ok(challenge);
  assert.ok(!consent.href.includes('CANARY'));
  const connected = await connections.complete({
    ...session,
    callbackUrl: `${callback}?code=FIGMA_CODE_CANARY&state=${consent.searchParams.get('state')}&iss=https%3A%2F%2Fapi.figma.com`,
  });
  assert.equal(connected.status, 'connected');
  assert.equal(exchanges, 1);
  assert.deepEqual(await connections.toolsForBot('scout'), []);
  const execute = (callId: string, toolName = 'get_design_context') =>
    connections.execute({
      taskId: 'task',
      callId,
      botId: 'scout',
      connectionId: connection.id,
      toolName,
      args: {},
      authorize: async () => {},
    });
  await assert.rejects(execute('denied'), { code: 'forbidden' });
  await connections.grant(connection.id, { botId: 'scout', tools: ['get_design_context'] });
  const result = await execute('read');
  assert.match(JSON.stringify(result), /Frame context \[redacted\]/);
  const modelContent = record(result).modelContent;
  assert.ok(Array.isArray(modelContent));
  assert.ok(modelContent.some((part: unknown) => record(part).type === 'image'));
  assert.deepEqual(await execute('read'), result);
  assert.deepEqual(calls, ['get_design_context'], 'receipt replay does not rerun the tool');
  await assert.rejects(execute('write-denied', 'fixture_canvas_write'), { code: 'forbidden' });
  await assert.rejects(
    connections.grant(connection.id, {
      botId: 'scout',
      tools: ['fixture_canvas_write'],
      allowWrites: false,
    }),
    { code: 'invalid_grant' },
  );
  await connections.grant(connection.id, {
    botId: 'scout',
    tools: ['fixture_canvas_write'],
    allowWrites: true,
  });
  await execute('write', 'fixture_canvas_write');
  await connections.disconnect(connection.id);
  await assert.rejects(execute('disconnected', 'fixture_canvas_write'), {
    code: 'reconnect_required',
  });
  assert.deepEqual(calls, ['get_design_context', 'fixture_canvas_write']);
  const stored = await store.query(
    'SELECT json::text AS data FROM connections UNION ALL SELECT result::text FROM connector_operations',
  );
  assert.ok(!JSON.stringify({ state: await connections.state(), stored }).includes('CANARY'));
});
