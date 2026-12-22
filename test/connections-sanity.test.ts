import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { OAuthDiscovery } from '../src/connections/oauth-discovery.ts';
import type { ConnectionFetch } from '../src/connections/types.ts';
import { record } from '../shared/contracts/validation.ts';

const issuer = 'https://mcp.sanity.io';
const callback = 'https://bots.example/api/connections/callback';
// Public metadata observed 2026-11-16. Tokens and tools below are synthetic.
const metadata = {
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  registration_endpoint: `${issuer}/register`,
  response_types_supported: ['code'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  scopes_supported: ['global'],
};

test('root resource spelling is preserved while mismatched resource identities remain blocked', async () => {
  for (const resource of [
    issuer,
    `${issuer}/`,
    `${issuer}/mcp`,
    `${issuer}/?x=1`,
    'https://other.example',
    null,
  ]) {
    let requests = 0;
    const discovery = new OAuthDiscovery(async () => {
      requests++;
      return Response.json(
        requests === 1
          ? { resource, authorization_servers: [issuer], scopes_supported: ['global'] }
          : metadata,
      );
    }, callback);
    if (resource === issuer || resource === `${issuer}/`) {
      assert.equal((await discovery.discover(`${issuer}/`)).resource, resource);
    } else {
      await assert.rejects(discovery.discover(`${issuer}/`), { code: 'unsupported_auth' });
      assert.equal(requests, 1);
    }
    discovery.close();
  }
});

test('Sanity browser consent, tool discovery and explicit grants use the public connection service', async (t) => {
  const database = process.env.TEST_DATABASE_URL;
  assert.ok(database, 'Run through npm test with the isolated test database');
  const schema = 'sanity_' + randomUUID().replaceAll('-', '');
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
  let registrations = 0,
    exchanges = 0,
    challenge = '';
  const fetch: ConnectionFetch = async (url, init = {}) => {
    if (url === `${issuer}/.well-known/oauth-protected-resource`)
      return Response.json({
        resource: issuer,
        authorization_servers: [issuer],
        scopes_supported: ['global'],
      });
    if (url === `${issuer}/.well-known/oauth-authorization-server`) return Response.json(metadata);
    if (url === `${issuer}/register`) {
      registrations++;
      const registration = record(JSON.parse(String(init.body)) as unknown);
      assert.deepEqual(registration.redirect_uris, [callback]);
      assert.equal(registration.token_endpoint_auth_method, 'none');
      return Response.json({ client_id: 'public-client', token_endpoint_auth_method: 'none' });
    }
    if (url === `${issuer}/token`) {
      exchanges++;
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get('resource'), issuer);
      assert.equal(form.get('client_id'), 'public-client');
      assert.equal(form.get('client_secret'), null);
      assert.equal(
        createHash('sha256')
          .update(form.get('code_verifier') || '')
          .digest('base64url'),
        challenge,
      );
      return Response.json({
        access_token: 'SANITY_ACCESS_CANARY',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'global',
      });
    }
    assert.equal(url, `${issuer}/`);
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer SANITY_ACCESS_CANARY');
    const request = record(JSON.parse(String(init.body)) as unknown);
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result;
    if (request.method === 'initialize')
      result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
    else if (request.method === 'tools/list')
      result = {
        tools: [
          {
            name: 'fixture_query',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'fixture_patch',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: false },
          },
        ],
      };
    else {
      assert.equal(request.method, 'tools/call');
      calls.push(String(record(request.params).name));
      result = { content: [{ type: 'text', text: 'Content SANITY_ACCESS_CANARY' }] };
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  };
  const connections = (service = await new ConnectionService({
    repository: new ConnectionRepository(store),
    redirectUri: callback,
    fetch,
  }).init());
  await connections.install('sanity');
  const connection = await connections.create({
    pluginId: 'sanity',
    definitionId: 'sanity',
    authProfile: 'oauth',
    trusted: true,
  });
  const session = { sessionId: 'operator', sessionExpiresAt: Date.now() + 60_000 };
  const start = await connections.connect(connection.id, session);
  assert.ok('authorizationUrl' in start && typeof start.authorizationUrl === 'string');
  const consent = new URL(start.authorizationUrl);
  assert.equal(consent.origin + consent.pathname, `${issuer}/authorize`);
  assert.equal(consent.searchParams.get('resource'), issuer);
  assert.equal(consent.searchParams.get('scope'), 'global');
  assert.equal(consent.searchParams.get('code_challenge_method'), 'S256');
  challenge = consent.searchParams.get('code_challenge') || '';
  const connected = await connections.complete({
    ...session,
    callbackUrl: `${callback}?code=SANITY_CODE_CANARY&state=${consent.searchParams.get('state')}`,
  });
  assert.equal(connected.status, 'connected');
  assert.equal(registrations, 1);
  assert.equal(exchanges, 1);
  assert.deepEqual(await connections.toolsForBot('scout'), []);
  const execute = (callId: string, toolName = 'fixture_query') =>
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
  await connections.grant(connection.id, { botId: 'scout', tools: ['fixture_query'] });
  const result = await execute('read');
  assert.match(JSON.stringify(result), /Content \[redacted\]/);
  assert.deepEqual(await execute('read'), result);
  await assert.rejects(execute('write-denied', 'fixture_patch'), { code: 'forbidden' });
  await assert.rejects(
    connections.grant(connection.id, {
      botId: 'scout',
      tools: ['fixture_patch'],
      allowWrites: false,
    }),
    { code: 'invalid_grant' },
  );
  await connections.grant(connection.id, {
    botId: 'scout',
    tools: ['fixture_patch'],
    allowWrites: true,
  });
  await execute('write', 'fixture_patch');
  assert.deepEqual(calls, ['fixture_query', 'fixture_patch']);
  await connections.disconnect(connection.id);
  await assert.rejects(execute('disconnected', 'fixture_patch'), { code: 'reconnect_required' });
  const stored = await store.query(
    'SELECT json::text AS data FROM connections UNION ALL SELECT result::text FROM connector_operations',
  );
  assert.ok(!JSON.stringify({ state: await connections.state(), stored }).includes('CANARY'));
});
