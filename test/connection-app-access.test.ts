import test from 'node:test';
import assert from 'node:assert/strict';
import { appAccessGrant, appAccessState } from '../web/features/connections/app-access.ts';
import type { ConnectionTool } from '../web/features/connections/contracts.ts';
import { testStore } from './helpers/model-database.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { PluginRegistry } from '../src/connections/registry.ts';

const tools: ConnectionTool[] = [
  { name: 'search', effect: 'read' },
  { name: 'update', effect: 'write' },
];

test('access levels explicitly grant none, read-only, or read/write tools', () => {
  assert.deepEqual(appAccessGrant('bot', tools, 'none'), {
    botId: 'bot', tools: [], allowWrites: false,
  });
  assert.deepEqual(appAccessGrant('bot', tools, 'read'), {
    botId: 'bot', tools: ['search'], allowWrites: false,
  });
  assert.deepEqual(appAccessGrant('bot', tools, 'write'), {
    botId: 'bot', tools: ['search', 'update'], allowWrites: true,
  });
  for (const level of ['none', 'read', 'write'] as const) {
    assert.equal(appAccessState(appAccessGrant('bot', tools, level), tools), level);
  }
});

test('read-only providers never gain write authority and write-only providers grant no read access', () => {
  const readOnly = tools.slice(0, 1), writeOnly = tools.slice(1);
  const grant = appAccessGrant('bot', readOnly, 'write');
  assert.equal(grant.allowWrites, false);
  assert.equal(appAccessState(grant, readOnly), 'read');
  assert.deepEqual(appAccessGrant('bot', writeOnly, 'read').tools, []);
  assert.equal(appAccessState(appAccessGrant('bot', [], 'none'), []), 'none');
});

test('partial, stale, and newly discovered permissions stay custom without broadening access', () => {
  const reads = [...tools, { name: 'list', effect: 'read' } satisfies ConnectionTool];
  const partial = { botId: 'bot', tools: ['search'], allowWrites: false };
  assert.equal(appAccessState(partial, reads), 'custom');
  assert.deepEqual(partial, { botId: 'bot', tools: ['search'], allowWrites: false });
  assert.equal(appAccessState({ ...partial, tools: ['search', 'update'] }, tools), 'custom');
  assert.equal(appAccessState({ ...partial, tools: ['old'], allowWrites: true }, tools), 'custom');
  const full = appAccessGrant('bot', tools, 'write');
  assert.equal(appAccessState(full, [...tools, { name: 'create', effect: 'write' }]), 'custom');
  assert.equal(appAccessState(appAccessGrant('bot', tools, 'read'), [...tools, { name: 'create', effect: 'write' }]), 'read');
});

test('saved access levels fence real connector calls when downgraded or revoked', async t => {
  const store = await testStore(t);
  const registry = new PluginRegistry([{
    id: 'access-fixture', name: 'Access fixture', version: '1.0.0', description: 'Test', skills: [],
    connections: [{ id: 'service', name: 'Access fixture', transport: 'api', adapter: 'access-fixture', endpoint: 'https://service.example/mcp', authProfiles: ['none'], scopes: [] }],
  }]);
  const calls: string[] = [];
  registry.registerAdapter('access-fixture', () => ({
    async listTools() {
      return tools.map(tool => ({ name: tool.name, effect: tool.effect, description: tool.name, inputSchema: { type: 'object' } }));
    },
    async callTool(name) {
      calls.push(name);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  }));
  const service = await new ConnectionService({ repository: new ConnectionRepository(store), registry, redirectUri: 'https://bots.example/api/connections/callback' }).init();
  t.after(() => service.close());
  await service.install('access-fixture');
  const connection = await service.create({ pluginId: 'access-fixture', definitionId: 'service', authProfile: 'none', trusted: true });
  await service.connect(connection.id, { sessionId: 'operator', sessionExpiresAt: Date.now() + 60_000 });
  let sequence = 0;
  const execute = (toolName: string) => service.execute({
    taskId: 'task', callId: `call-${++sequence}`, botId: 'scout', connectionId: connection.id,
    toolName, args: {}, authorize: async () => {},
  });
  await service.grant(connection.id, appAccessGrant('scout', tools, 'write'));
  await execute('search');
  await execute('update');
  await service.grant(connection.id, appAccessGrant('scout', tools, 'read'));
  assert.deepEqual((await service.toolsForBot('scout')).map(tool => tool.name), ['search']);
  await execute('search');
  await assert.rejects(execute('update'), { code: 'forbidden' });
  await service.grant(connection.id, appAccessGrant('scout', tools, 'none'));
  assert.deepEqual(await service.toolsForBot('scout'), []);
  await assert.rejects(execute('search'), { code: 'forbidden' });
  await assert.rejects(execute('update'), { code: 'forbidden' });
  assert.deepEqual(calls, ['search', 'update', 'search']);
});
