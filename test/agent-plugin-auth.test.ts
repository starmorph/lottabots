import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexPluginAuth } from '../src/agent-plugins/codex-auth.ts';
import { CodexFigmaClient, type CodexMcpTransport } from '../src/agent-plugins/codex-client.ts';
import type { ConnectionRecord } from '../src/connections/types.ts';

const connection: ConnectionRecord = { id: 'connection', botId: 'botinsky', pluginId: 'figma', definitionId: 'figma-codex', name: 'Figma', endpoint: 'https://mcp.figma.com/mcp', authProfile: 'oauth', createdAt: 1, version: 1, status: 'not_connected' };
const callback = 'https://bots.example/api/connections/callback';
const state = 'expected-oauth-state';
function transport() {
  const calls: { method: string; params: unknown }[] = [];
  let closed = false;
  const remote: CodexMcpTransport = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'mcpServer/oauth/login') {
        const url = new URL('https://www.figma.com/oauth/mcp');
        url.searchParams.set('state', state); url.searchParams.set('redirect_uri', 'http://127.0.0.1:41986/callback');
        return { authorizationUrl: url.href };
      }
      if (method === 'thread/start') return { thread: { id: 'thread' } };
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'figma', authStatus: 'oAuth', tools: {
        whoami: { inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        use_figma: { inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        unknown: { inputSchema: { type: 'object' } },
      } }] };
      if (method === 'mcpServer/resource/read') return { contents: [{ text: 'Official skill guidance' }] };
      return { content: [] };
    },
    async forwardCallback(url) { calls.push({ method: 'callback', params: url }); },
    async loginCompleted() { return true; },
    close() { closed = true; }, isAlive: () => !closed,
  };
  return { remote, calls, closed: () => closed };
}
test('Codex OAuth binds the return to the operator and consumes codes once without exposing credentials', async () => {
  const fake = transport();
  const auth = new CodexPluginAuth(async botId => { assert.equal(botId, 'botinsky'); return fake.remote; }, callback, () => 1000);
  const context = { sessionId: 'operator', sessionExpiresAt: 1_000_000 };
  const started = await auth.begin(connection, context);
  assert.equal(new URL(started.relayUrl).origin, 'http://127.0.0.1:41986');
  const returned = `${callback}?state=${state}&code=ONE_TIME_CODE&iss=https%3A%2F%2Fapi.figma.com`;
  await assert.rejects(auth.complete(returned, { ...context, sessionId: 'other' }));
  assert.equal(fake.calls.filter(c => c.method === 'callback').length, 0);
  const result = await auth.complete(returned, context);
  assert.equal(result.connectionId, connection.id);
  assert.ok(!JSON.stringify(result).includes('ONE_TIME_CODE'));
  assert.equal(fake.calls.filter(c => c.method === 'callback').length, 1);
  await assert.rejects(auth.complete(returned, context));
  assert.equal(fake.calls.filter(c => c.method === 'callback').length, 1);
  result.client.close?.(); assert.equal(fake.closed(), true);
});
test('logout cancels an in-flight runner startup and closes the late transport', async () => {
  const fake = transport();
  let resolve: (value: CodexMcpTransport) => void = () => undefined;
  const open = new Promise<CodexMcpTransport>(done => { resolve = done; });
  const auth = new CodexPluginAuth(() => open, callback, () => 1000);
  const pending = auth.begin(connection, { sessionId: 'operator', sessionExpiresAt: 1_000_000 });
  await Promise.resolve(); auth.clearSession('operator'); resolve(fake.remote);
  await assert.rejects(pending); assert.equal(fake.closed(), true);
});
test('wrong issuer and duplicate return fields never exchange a code', async () => {
  for (const query of [`state=${state}&code=c&iss=https%3A%2F%2Fevil.example`, `state=${state}&state=${state}&code=c&iss=https%3A%2F%2Fapi.figma.com`]) {
    const fake = transport(); const auth = new CodexPluginAuth(async () => fake.remote, callback, () => 1000);
    const context = { sessionId: 'operator', sessionExpiresAt: 1_000_000 };
    await auth.begin(connection, context);
    await assert.rejects(auth.complete(`${callback}?${query}`, context));
    assert.equal(fake.calls.filter(c => c.method === 'callback').length, 0);
    auth.close();
  }
});
test('canvas execution is always write-gated and official skill reads are constrained', async () => {
  const fake = transport(); const client = await CodexFigmaClient.open(fake.remote);
  const tools = await client.listTools();
  assert.equal(tools.find(t => t.name === 'whoami')?.effect, 'read');
  assert.equal(tools.find(t => t.name === 'use_figma')?.effect, 'write');
  assert.equal(tools.find(t => t.name === 'unknown')?.effect, 'write');
  await assert.rejects(client.callTool('read_figma_skill', { uri: 'https://evil.example' }));
  await assert.rejects(client.callTool('read_figma_skill', { uri: 'skill://figma/../../credentials' }));
  assert.deepEqual(await client.callTool('read_figma_skill', { uri: 'skill://figma/figma-use/SKILL.md' }), { content: [{ type: 'text', text: 'Official skill guidance' }], isError: false });
  client.close(); await assert.rejects(client.listTools());
});
