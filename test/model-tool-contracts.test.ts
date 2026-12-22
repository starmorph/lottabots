import { availableTools, computerReady } from '../src/agent/tools.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Ajv } from 'ajv';
import { diagnosticTools, verifyModelTools } from '../src/providers/tool-diagnostics.ts';
import { isRecord, record } from '../shared/contracts/validation.ts';
import { checkStrictSchema } from './helpers/openai-schema.ts';

const credentials = { getHeaders: async () => ({ Authorization: 'Bearer fixture' }), invalidate() {} };
const env = (provider: string) => ({ MODEL_PROVIDER: provider, MODEL_AUTH_MODE: 'workload-identity', RENDER: 'true', OPENAI_IDENTITY_PROVIDER_ID: 'idp_fixture', OPENAI_SERVICE_ACCOUNT_ID: 'svc_fixture', OPENAI_IDENTITY_TOKEN_FILE: '/fixture', ANTHROPIC_FEDERATION_RULE_ID: 'fixture', ANTHROPIC_ORGANIZATION_ID: 'fixture', ANTHROPIC_SERVICE_ACCOUNT_ID: 'fixture', ANTHROPIC_IDENTITY_TOKEN_FILE: '/fixture' });
function response(provider: string) {
  const events = provider === 'openai'
    ? [{ type: 'response.completed', response: { id: 'resp_fixture', model: 'gpt-6.1-sol', status: 'completed', output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]
    : [{ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' }];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

for (const provider of ['openai', 'anthropic']) {
  test(`${provider}: every production tool serializes to a valid provider request without actions`, async () => {
    let body: Record<string, unknown> = {}, calls = 0;
    const result = await verifyModelTools({ env: env(provider), credentials, fetch: async (_url, init) => {
      calls++;
      body = record(JSON.parse(String(init?.body)));
      return response(provider);
    } });
    assert.equal(result.ok, true);
    assert.equal(calls, 1);
    assert.deepEqual(body.tool_choice, provider === 'openai' ? 'none' : { type: 'none' });
    assert.ok(Array.isArray(body.tools));
    assert.equal(body.tools.length, diagnosticTools().length);
    const names = diagnosticTools().map((tool) => tool.name);
    for (const name of ['create_bot', 'update_bot', 'coding_agent', 'call_connector_tool', 'computer', 'web_search', 'start_computer']) assert.ok(names.includes(name), name);
    const ajv = new Ajv({ strict: false });
    for (const item of body.tools) {
      const tool = record(item);
      const schema = provider === 'openai' ? tool.parameters : tool.input_schema;
      if (schema === undefined) continue; // Provider-native tools have no JSON schema.
      assert.ok(isRecord(schema), String(tool.name));
      assert.equal(ajv.validateSchema(schema), true, JSON.stringify(ajv.errors));
      if (tool.strict === true) checkStrictSchema(schema, String(tool.name));
    }
  });
}

test('schema diagnostic reports a sanitized provider rejection once, without retrying', async () => {
  let calls = 0;
  const result = await verifyModelTools({ env: env('openai'), credentials, fetch: async () => {
    calls++;
    return Response.json({ error: { code: 'invalid_function_parameters', type: 'invalid_request_error', param: 'tools[0].parameters', message: "Invalid schema for function 'SECRET-ECHO': minProperties is not permitted" } }, { status: 400 });
  } });
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
  assert.equal(result.failure?.reason, 'invalid_tool_schema');
  assert.equal(result.failure?.providerCode, 'invalid_function_parameters');
  assert.equal(result.failure?.parameter, 'tools[0].parameters');
  assert.doesNotMatch(JSON.stringify(result), /SECRET|Bearer|fixture/);
});


test('a standalone presence check grants no tools even with a ready computer', () => {
  const state = { enabledTools: ['computer', 'run_command'], desktop: { status: 'ready', stopped: false } };
  for (const prompt of ['u there?', ' Are you there?! ']) {
    assert.deepEqual(availableTools({ ...state, prompt }), []);
    assert.equal(computerReady({ ...state, prompt }), false);
  }
  assert.ok(availableTools({ ...state, prompt: 'Are you there? Please list the project files.' }).length);
});
