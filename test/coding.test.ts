import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { codingInput } from '../shared/contracts/coding.ts';
import { availableTools } from '../src/agent/tools.ts';
import { codingInvocation } from '../workspace/coding-agent.ts';
import { codingModelGateway } from '../src/coding/model-gateway.ts';
import { executeCodingAgent } from '../src/coding/runner.ts';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { record } from '../shared/contracts/validation.ts';

const env = { MODEL_PROVIDER: 'openai', MODEL_AUTH_MODE: 'workload-identity', OPENAI_IDENTITY_TOKEN_FILE: '/trusted/identity', OPENAI_IDENTITY_PROVIDER_ID: 'provider', OPENAI_SERVICE_ACCOUNT_ID: 'account', OPENAI_MODEL: 'operator-model' };
const credentials = { getHeaders: async () => ({ Authorization: 'Bearer SECRET-CANARY' }), invalidate() {} };

test('legacy Claude gateway rejects hosted MCP, unknown tools, server fields and execution betas before authentication', async () => {
  let authenticated = 0, sent = 0;
  const options = {
    agent: 'claude_code' as const,
    env: { MODEL_PROVIDER: 'anthropic', MODEL_AUTH_MODE: 'workload-identity', ANTHROPIC_FEDERATION_RULE_ID: 'rule', ANTHROPIC_ORGANIZATION_ID: 'org', ANTHROPIC_SERVICE_ACCOUNT_ID: 'account', ANTHROPIC_IDENTITY_TOKEN_FILE: '/trusted/identity' },
    credentials: { getHeaders: async () => { authenticated++; return { Authorization: 'Bearer fixture' }; }, invalidate() {} },
    authorize: async () => {},
    fetch: async () => { sent++; return Response.json({}); },
  };
  for (const body of [
    { mcp_servers: [{ type: 'url', name: 'remote', url: 'https://example.com/mcp' }], tools: [{ type: 'mcp_toolset', mcp_server_name: 'remote' }] },
    { mcp_servers: [] }, { container: 'server-container' },
    ...['mcp_toolset', 'web_search_20250305', 'code_execution_20250825', 'future_hosted_tool'].map(type => ({ tools: [{ type, name: 'tool', input_schema: {} }] })),
    { tools: {} }, { tools: [null] }, { tools: [{ name: 'tool', input_schema: {}, hosted: true }] },
  ]) await assert.rejects(codingModelGateway(options).request({ id: 1, path: '/v1/messages', body: JSON.stringify(body) }), /local tools|Hosted tools/);
  for (const beta of ['mcp-client-2025-11-20', 'claude-code-20250219,mcp-client-2026-09-15', 'future-execution-2027-01-01'])
    await assert.rejects(codingModelGateway(options).request({ id: 1, path: '/v1/messages', body: '{}', beta }), /beta capability/);
  assert.equal(authenticated, 0); assert.equal(sent, 0);
  await codingModelGateway({ ...options, fetch: async (_url, init) => {
    const body = record(JSON.parse(String(init?.body)) as unknown);
    assert.deepEqual(body.tools, [{ name: 'local_shell', input_schema: { type: 'object' } }]);
    assert.equal(new Headers(init?.headers).get('anthropic-beta'), 'claude-code-20250219');
    return Response.json({});
  } }).request({ id: 1, path: '/v1/messages', beta: 'claude-code-20250219', body: JSON.stringify({ messages: [], max_tokens: 1024, tools: [{ name: 'local_shell', input_schema: { type: 'object' } }] }) });
});
const input = (id = 1) => ({ id, path: '/v1/responses', body: JSON.stringify({ model: 'guest-choice', input: 'fix code', stream: true, tools: [{ type: 'function', name: 'shell' }] }) });

test('coding tools require grants, validate directory and do not require an installed skill', () => {
  assert.ok(!availableTools().some(t => t.name === 'coding_agent' || t.name === 'run_command'));
  assert.ok(availableTools({ enabledTools: ['coding'] }).some(t => t.name === 'coding_agent'));
  assert.ok(availableTools({ enabledTools: ['skills_run'] }).some(t => t.name === 'run_command'));
  assert.deepEqual(codingInput({ agent: 'codex', prompt: 'Fix it' }), { agent: 'codex', prompt: 'Fix it', directory: '.' });
  for (const directory of ['../repo', '/tmp/repo', 'repo/../other', 'repo//other', '.git', 'repo;rm'])
    assert.throws(() => codingInput({ agent: 'codex', prompt: 'Fix', directory }));
});

test('CLI invocations use a local gateway with no keys, identities, interactive login or host config', () => {
  const codex = codingInvocation({ agent: 'codex', model: 'model' }, 'http://127.0.0.1:1234');
  assert.equal(codex.args[0], 'exec'); assert.ok(codex.args.includes('--ephemeral'));
  assert.ok(codex.args.includes('model_providers.render_gateway.request_max_retries=0'));
  assert.deepEqual(codex.env, {});
  const claude = codingInvocation({ agent: 'claude_code', model: 'model' }, 'http://127.0.0.1:1234');
  assert.ok(claude.args.includes('--bare')); assert.ok(claude.args.includes('--print'));
  assert.equal(claude.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1234');
  assert.equal(claude.env.ANTHROPIC_API_KEY, 'render-local-gateway-placeholder');
  assert.doesNotMatch(JSON.stringify([codex, claude]), /SECRET-CANARY|\/trusted\/identity/);
});

test('gateway uses federated headers only upstream, pins destination/model and delivers bounded SSE', async () => {
  let checks = 0, calls = 0;
  const gateway = codingModelGateway({ agent: 'codex', env, credentials, authorize: async () => { checks++; }, fetch: async (url, init) => {
    calls++; assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer SECRET-CANARY');
    assert.equal(init?.redirect, 'error');
    const body = record(JSON.parse(String(init?.body)) as unknown);
    assert.equal(body.model, 'operator-model'); assert.equal(body.store, false);
    return new Response('data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream', 'x-secret': 'SECRET-CANARY' } });
  } });
  const reply = await gateway.request(input());
  assert.equal(reply.contentType, 'text/event-stream'); assert.equal(checks, 3); assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(reply), /SECRET-CANARY/);
  await assert.rejects(gateway.request(input()), /repeated/); assert.equal(calls, 1);
});

test('gateway denies unsupported hosts, endpoints, hosted tools, stale work and static auth', async () => {
  let calls = 0;
  const options = { agent: 'codex' as const, env, credentials, authorize: async () => {}, fetch: async () => { calls++; return Response.json({}); } };
  for (const path of ['https://evil.example/v1/responses', '/v1/files', '/v1/responses?redirect=evil'])
    await assert.rejects(codingModelGateway(options).request({ ...input(), path }), /endpoint/);
  await assert.rejects(codingModelGateway(options).request({ ...input(), body: JSON.stringify({ tools: [{ type: 'mcp', server_url: 'https://evil.example' }] }) }), /local tools/);
  await assert.rejects(codingModelGateway({ ...options, authorize: async () => { throw new Error('stale task'); } }).request(input()), /stale/);
  assert.throws(() => codingModelGateway({ ...options, env: { ...env, MODEL_AUTH_MODE: 'api-key' } }), /workload identity/);
  assert.throws(() => codingModelGateway({ ...options, agent: 'claude_code' }), /matching/);
  assert.equal(calls, 0);
});

test('upstream failures and oversized replies are not retried or exposed', async () => {
  let calls = 0;
  for (const failure of ['network', 'http', 'oversize']) {
    const gateway = codingModelGateway({ agent: 'codex', env, credentials, authorize: async () => {}, fetch: async () => {
      calls++;
      if (failure === 'network') throw new Error('SECRET-CANARY');
      return new Response(failure === 'http' ? 'SECRET-CANARY' : 'a'.repeat(8_000_001), { status: failure === 'http' ? 401 : 200 });
    } });
    await assert.rejects(gateway.request(input()), error => { assert.ok(error instanceof Error); assert.doesNotMatch(error.message, /SECRET-CANARY/); return true; });
  }
  assert.equal(calls, 3);
});

test('Claude gateway uses its federation and fixed Messages/token-count endpoints', async () => {
  const gateway = codingModelGateway({ agent: 'claude_code', env: { MODEL_PROVIDER: 'anthropic', MODEL_AUTH_MODE: 'workload-identity', ANTHROPIC_FEDERATION_RULE_ID: 'rule', ANTHROPIC_ORGANIZATION_ID: 'org', ANTHROPIC_SERVICE_ACCOUNT_ID: 'account', ANTHROPIC_IDENTITY_TOKEN_FILE: '/trusted/identity' }, credentials, authorize: async () => {}, fetch: async (url, init) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages/count_tokens');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer SECRET-CANARY');
    assert.equal(new Headers(init?.headers).get('anthropic-version'), '2023-06-01');
    return Response.json({ input_tokens: 2 });
  } });
  assert.equal((await gateway.request({ id: 1, path: '/v1/messages/count_tokens', body: '{}' })).status, 200);
});

test('SDK bridge handles split frames without putting provider credentials in uploads or commands', async () => {
  const uploads: string[] = [], commands: string[] = []; let checks = 0;
  const frame = JSON.stringify(input()) + '\n';
  const sandboxes: Parameters<typeof executeCodingAgent>[0]['sandboxes'] = {
    upload: async (_id, _path, bytes) => { uploads.push(String(bytes)); },
    exec: async (_id, command) => {
      commands.push(command);
      return (async function* () {
        if (command.includes('runuser')) {
          yield { type: 'output' as const, stream: 'stdout' as const, data: frame.slice(0, 7) };
          yield { type: 'output' as const, stream: 'stdout' as const, data: frame.slice(7) };
        }
        yield { type: 'exit' as const, exit_code: 0 };
      })();
    },
    download: async () => ({ data: Buffer.from('{"stdout":"fixed","exitCode":0,"outputs":[]}'), size: 44, contentType: 'application/json' }),
  };
  const gateway = codingModelGateway({ agent: 'codex', env, credentials, authorize: async () => {}, fetch: async () => Response.json({ done: true }) });
  const result = await executeCodingAgent({ sandboxes, callId: 'code', authorize: async () => { checks++; }, gateway,
    payload: { sandboxId: 'sbx-test', operation: { name: 'coding_agent', args: { agent: 'codex', prompt: 'Fix' } }, skills: [], attachments: [] } });
  assert.equal(result.stdout, 'fixed'); assert.equal(commands.length, 2); assert.ok(checks >= 5);
  assert.doesNotMatch(JSON.stringify({ uploads, commands }), /SECRET-CANARY|\/trusted\/identity/);
  assert.ok(uploads.some(value => value.startsWith('{"status":') && record(JSON.parse(value) as unknown).body === '{"done":true}'));
});

async function setup(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_coding_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url }); await admin.connect(); await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const bot = await store.createBot({ name: 'Coder', enabledTools: ['coding', 'skills_run'] }, 'coder');
  const lab = await Lab.open(store, { agentConfigured: true, seconds: 900, port: 0, bridgeSecret: 'b'.repeat(40), publicUrl: 'https://example.test', modelProvider: 'openai' }, { dispatch: async () => 'run', terminate: async () => {} });
  t.after(async () => { await lab.close(); await store.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const task = await lab.submit(bot.id, 'Fix code'); await lab.pump(bot.id);
  const pending = await store.task(task.id);
  const identity = { attemptId: pending.attemptId!, executionId: 'worker' }; await lab.claimRun(task.id, identity);
  return { lab, store, task, identity, bot };
}

test('coding lifecycle reuses its bot sandbox without desktop, fences cancellation and preserves receipts', async t => {
  const { lab, store, task, identity, bot } = await setup(t);
  const call = { ...identity, callId: 'coding', name: 'coding_agent', args: { agent: 'codex', prompt: 'Fix' } };
  await assert.rejects(lab.skillStart(task.id, { ...call, args: { agent: 'claude_code', prompt: 'Fix' } }), /matching/);
  await lab.skillStart(task.id, call);
  await lab.requestWorkspace(task.id, { ...identity, callId: 'coding', reason: 'Code' });
  const session = lab.desktop(bot.id)!; session.sandboxId = 'sbx-test'; session.workspaceReady = true;
  const payload = await lab.skillInput(task.id, call); assert.equal(payload.sandboxId, 'sbx-test'); assert.equal(session.computerRequested, false);
  assert.deepEqual(await lab.codingAuthorize(task.id, call), { authorized: true });
  const result = await lab.skillFinish(task.id, { ...identity, callId: 'coding', stdout: 'Fixed', outputs: [], exitCode: 0 });
  assert.deepEqual(await lab.skillStart(task.id, call), { completed: true, result });
  await assert.rejects(lab.codingAuthorize(task.id, call), /no longer active/);
  const next = { ...call, callId: 'cancelled' }; await lab.skillStart(task.id, next); await lab.skillInput(task.id, next);
  await lab.pause(bot.id);
  await assert.rejects(lab.codingAuthorize(task.id, next));
  assert.deepEqual(await lab.skillFinish(task.id, { ...identity, callId: 'cancelled', stdout: 'Late', outputs: [] }), { ignored: true });
  assert.equal((await store.skillOperation(task.id, 'cancelled'))?.status, 'interrupted');
});
