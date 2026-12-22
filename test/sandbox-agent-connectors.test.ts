import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { testStore } from './helpers/model-database.ts';
import { guestRuntime } from './helpers/guest-runtime.ts';
import { Lab } from '../src/lab.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { PluginRegistry } from '../src/connections/registry.ts';
import { ConnectionError } from '../src/connections/http.ts';
import { toolResult } from '../shared/contracts/agent-values.ts';
import { record } from '../shared/contracts/validation.ts';
import type { AgentOptions, ContentBlock, TranscriptMessage } from '../shared/contracts/model.ts';

function images(messages: TranscriptMessage[]): ContentBlock[] {
  return messages.flatMap((message) => message.content.flatMap((block) =>
    block.type === 'tool_result' && Array.isArray(block.content) ? block.content : [block]
  )).filter((block) => block.type === 'image');
}
async function fixture(t: TestContext, remote: () => Promise<unknown>) {
  const store = await testStore(t);
  store.defaultModel = { provider: 'openai', model: 'test-model' };
  let calls = 0;
  const registry = new PluginRegistry([{ id: 'fixture', name: 'Local parity fixture', version: '1.0.0', description: 'Local regression', skills: [], connections: [
    { id: 'service', name: 'Fixture service', transport: 'api', adapter: 'fixture', endpoint: 'https://fixture.example/mcp', authProfiles: ['none'], scopes: [] },
  ] }]);
  registry.registerAdapter('fixture', () => ({
    listTools: async () => [
      { name: 'inspect', description: 'Read a synthetic image', effect: 'read', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      { name: 'append', description: 'Write a synthetic item', effect: 'write', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    ],
    callTool: async () => { calls++; return remote(); },
  }));
  const service = await new ConnectionService({
    repository: new ConnectionRepository(store), registry, redirectUri: 'http://127.0.0.1:4320/api/connections/callback',
    fetch: async () => assert.fail('Local adapter must not make network calls'),
  }).init();
  t.after(() => service.close());
  await service.install('fixture');
  const connection = await service.create({ pluginId: 'fixture', definitionId: 'service', authProfile: 'none', trusted: true });
  await service.connect(connection.id, { sessionId: 'fixture-operator', sessionExpiresAt: Date.now() + 600_000 });
  await service.grant(connection.id, { botId: 'scout', tools: ['inspect'], allowWrites: false });
  const lab = await Lab.open(store, { port: 0, bridgeSecret: 'fixture', agentConfigured: true, modelProvider: 'openai', model: 'test-model', seconds: 900, publicUrl: 'https://example.test' }, {
    dispatch: async () => 'fixture-workflow', terminate: async () => {},
  });
  t.after(() => lab.close());
  lab.connections = service;
  const task = await lab.submit('scout', 'Inspect the explicitly granted fixture');
  await lab.pump('scout');
  const queued = await store.task(task.id);
  assert.ok(queued.attemptId);
  const identity = { attemptId: queued.attemptId, executionId: 'connector-guest' };
  await lab.claimRun(task.id, identity);
  await lab.requestWorkspace(task.id, { ...identity, callId: 'agent', reason: 'Run the agent' }, false, true);
  const workspace = lab.desktop('scout');
  assert.ok(workspace);
  workspace.workspaceReady = true;
  const options = {
    getState: () => lab.taskContext(task.id, identity),
    event: (kind: string, text: string, metadata?: Record<string, unknown>) => lab.taskEvent(task.id, { ...identity, kind, text, metadata }),
    tool: async (input: Parameters<AgentOptions['tool']>[0]) => toolResult(await lab.taskTool(task.id, { ...input, ...identity })),
    action: async () => assert.fail('Connector must not take computer control'),
  };
  return { store, service, connection, lab, task, identity, options, calls: () => calls };
}

test('guest connector discovery and image result use the guarded runtime and completed replay dispatches once', { timeout: 30_000 }, async (t) => {
  const bytes = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#2474ff' } }).png().toBuffer();
  const f = await fixture(t, async () => ({ content: [
    { type: 'text', text: 'Fixture image' }, { type: 'image', mimeType: 'image/png', data: bytes.toString('base64') },
  ], structuredContent: { source: 'synthetic' } }));
  let turn = 0;
  const execution = guestRuntime(t, {
    ...f.options,
    modelRequest: async (messages, state) => {
      assert.equal(state.desktop, null);
      assert.equal(state.connectorTools?.length, 1);
      if (turn++ === 0) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'discovery', name: 'list_connector_tools', input: {} }] };
      if (turn === 2) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'inspect-image', name: 'call_connector_tool', input: { connectionId: f.connection.id, toolName: 'inspect', args: {} } }] };
      const image = images(messages)[0];
      assert.ok(image && image.type === 'image');
      const metadata = await sharp(Buffer.from(image.source.data, 'base64')).metadata();
      assert.equal(metadata.width, 3);
      assert.equal(metadata.height, 2);
      assert.match(JSON.stringify(messages), /Fixture image/);
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fixture image inspected.' }] };
    },
  });
  assert.equal(await execution.run(), 'Fixture image inspected.');
  assert.equal(turn, 3);
  assert.equal(f.calls(), 1);
  const epoch = (await f.store.task(f.task.id)).desktopEpoch ?? 0;
  const request = { name: 'call_connector_tool', args: { connectionId: f.connection.id, toolName: 'inspect', args: {} }, callId: 'inspect-image', epoch };
  const replay = record(await execution.request('tool', request));
  assert.ok(Array.isArray(replay.modelContent));
  assert.equal(f.calls(), 1);
  const unapproved = record(await execution.request('tool', { ...request, callId: 'unapproved-write', args: { ...request.args, toolName: 'append' } }));
  assert.equal(unapproved.isError, true);
  assert.equal(unapproved.code, 'forbidden');
  assert.equal(f.calls(), 1, 'write access is never implied by a read grant');
  await f.service.grant(f.connection.id, { botId: 'scout', tools: [], allowWrites: false });
  const revoked = record(await execution.request('tool', request));
  assert.equal(revoked.isError, true);
  assert.equal(revoked.modelContent, undefined);
  assert.doesNotMatch(JSON.stringify(revoked), /Fixture image/);
  assert.equal(f.calls(), 1, 'revoked grants cannot replay stored connector results');
});

test('a read the service rejects reaches the agent and the task continues', { timeout: 30_000 }, async (t) => {
  // Production: Notion answered a data-source read with an HTTP error, and the
  // task stopped as unconfirmed although a rejected read changes nothing.
  const f = await fixture(t, async () => {
    throw new ConnectionError('tool_error', 'Notion rejected the request (HTTP 404). Check the integration token, capabilities and shared pages. It was not retried.', { httpStatus: 404 });
  });
  let followUp: TranscriptMessage | undefined;
  let turn = 0;
  const result = await guestRuntime(t, {
    ...f.options,
    modelRequest: async (messages) => {
      if (turn++ === 0) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'read', name: 'call_connector_tool', input: { connectionId: f.connection.id, toolName: 'inspect', args: {} } }] };
      followUp = messages.at(-1);
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'That page is not shared with the integration.' }] };
    },
  }).run();
  assert.equal(result, 'That page is not shared with the integration.');
  assert.equal(f.calls(), 1);
  const block = followUp?.content[0];
  assert.ok(block && block.type === 'tool_result' && block.is_error === true);
  assert.match(JSON.stringify(block.content), /HTTP 404/);
  assert.equal((await f.store.bot('scout')).paused, false);
});

test('a connector failure that sent nothing reaches the agent as an error it can answer', { timeout: 30_000 }, async (t) => {
  const f = await fixture(t, async () => assert.fail('an unapproved write must not reach the connector'));
  let followUp: TranscriptMessage | undefined;
  let turn = 0;
  const result = await guestRuntime(t, {
    ...f.options,
    modelRequest: async (messages) => {
      if (turn++ === 0) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'write', name: 'call_connector_tool', input: { connectionId: f.connection.id, toolName: 'append', args: {} } }] };
      followUp = messages.at(-1);
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'That service only allows reads for me.' }] };
    },
  }).run();
  assert.equal(result, 'That service only allows reads for me.');
  assert.equal(f.calls(), 0);
  const block = followUp?.content[0];
  assert.ok(block && block.type === 'tool_result' && block.is_error === true);
  assert.match(JSON.stringify(block.content), /not allowed to use that connector tool/);
  assert.equal((await f.store.bot('scout')).paused, false, 'a certain failure does not pause the bot');
});

test('grant revocation while a guest connector call is in flight withholds the result and never retries it', { timeout: 30_000 }, async (t) => {
  let entered: () => void = () => {};
  let release: () => void = () => {};
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const canary = 'RESULT_AFTER_GRANT_REVOCATION';
  const f = await fixture(t, async () => { entered(); await gate; return { content: [{ type: 'text', text: canary }] }; });
  let models = 0;
  const execution = guestRuntime(t, {
    ...f.options,
    modelRequest: async () => {
      models++;
      return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'in-flight', name: 'call_connector_tool', input: { connectionId: f.connection.id, toolName: 'inspect', args: {} } }] };
    },
  });
  const running = execution.run();
  const rejected = assert.rejects(running, /no longer owns|paused|confirmed|unknown/i);
  await started;
  await f.service.grant(f.connection.id, { botId: 'scout', tools: [], allowWrites: false });
  release();
  await rejected;
  assert.equal(models, 1);
  assert.equal(f.calls(), 1);
  assert.ok(!execution.wire.join('\n').includes(canary));
  assert.deepEqual(await f.store.query('SELECT state,result FROM connector_operations'), [{ state: 'unknown', result: null }]);
  const stopped = await f.store.task(f.task.id);
  assert.equal(stopped.status, 'interrupted');
  assert.match(String(stopped.result), /^inspect could not be confirmed: Connector access changed during execution\./, 'the stop names the tool and the reason');
});
