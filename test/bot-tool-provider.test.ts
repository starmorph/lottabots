import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelClient } from '../src/providers/model.ts';
import { CREATE_BOT_TOOL, normalizeBotCreation } from '../shared/contracts/bot-creation.ts';
import { GET_BOT_TOOL, UPDATE_BOT_TOOL, normalizeBotCustomization } from '../shared/contracts/bot-customization.ts';
import { record } from '../shared/contracts/validation.ts';

import { checkStrictSchema } from './helpers/openai-schema.ts';

for (const tool of [CREATE_BOT_TOOL, UPDATE_BOT_TOOL, GET_BOT_TOOL]) {
  test(`${tool.name} sends a supported strict schema through the real OpenAI adapter`, async () => {
    let sent: unknown;
    const args = tool.name === 'create_bot'
      ? { name: 'Studio', appearance: { shape: null, color: 'Sky', face: null, accessory: null, shaded: null }, instructions: null, enabledTools: null, copySkills: null }
      : tool.name === 'update_bot'
        ? { botId: null, name: null, appearance: { shape: null, color: 'Sky', face: null, accessory: null, shaded: null }, instructions: null, expectedInstructions: null, enableTools: null, disableTools: null, saveSkills: null, copySkills: null, removeSkills: null }
        : { botId: null };
    const model = createModelClient({
      env: { MODEL_PROVIDER: 'openai', MODEL_AUTH_MODE: 'workload-identity', RENDER: 'true', OPENAI_IDENTITY_PROVIDER_ID: 'idp_fixture', OPENAI_SERVICE_ACCOUNT_ID: 'svc_fixture', OPENAI_IDENTITY_TOKEN_FILE: '/fixture/token' },
      credentials: { getHeaders: async () => ({ Authorization: 'Bearer fixture' }), invalidate() {} },
      fetch: async (_url, init) => {
        assert.ok(init);
        assert.equal(typeof init?.body, 'string');
        sent = JSON.parse(String(init.body));
        const event = { type: 'response.completed', response: { id: 'resp_fixture', model: 'gpt-6.1-sol', status: 'completed', output: [{ type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: tool.name, arguments: JSON.stringify(args), status: 'completed' }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } };
        return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const result = await model({ system: 'Protocol fixture.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Protocol fixture.' }] }], tools: [tool] });
    const tools = record(sent).tools;
    assert.ok(Array.isArray(tools));
    assert.equal(record(tools[0]).strict, true);
    checkStrictSchema(record(tools[0]).parameters, tool.name);
    const call = result.content.find((item) => item.type === 'tool_use');
    assert.ok(call);
    if (tool.name === 'create_bot') {
      const profile = normalizeBotCreation(call.input);
      assert.equal(profile.name, 'Studio');
      assert.equal(profile.appearance?.color, 4);
    } else if (tool.name === 'update_bot') {
      assert.deepEqual(normalizeBotCustomization(call.input).avatar, { color: 4 });
    } else assert.deepEqual(call.input, {});
  });
}
