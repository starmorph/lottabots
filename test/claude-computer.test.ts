import { diagnoseDesktopInput } from '../src/providers/protocol-diagnostics.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { availableTools } from '../src/agent/tools.ts';
import { createModelClient } from '../src/providers/model.ts';
import type { TranscriptMessage } from '../shared/contracts/model.ts';
import { record } from '../shared/contracts/validation.ts';

const ready = availableTools({
  enabledTools: ['computer'],
  desktop: { status: 'ready', stopped: false },
});
const system = 'Synthetic desktop test';
const env = { MODEL_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'test-only' };

function stream(
  model: string,
  actions: { id: string; name: string; input: Record<string, unknown> }[] = [],
) {
  const events: unknown[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
  ];
  const blocks = actions.length
    ? actions.map((call) => ({ ...call, type: 'tool_use', toolset_name: 'computer' }))
    : [{ type: 'text', text: 'OK' }];
  blocks.forEach((block, index) => {
    events.push(
      {
        type: 'content_block_start',
        index,
        content_block: 'input' in block ? { ...block, input: {} } : { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index,
        delta:
          'input' in block
            ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
            : { type: 'text_delta', text: block.text },
      },
      { type: 'content_block_stop', index },
    );
  });
  events.push(
    {
      type: 'message_delta',
      delta: { stop_reason: actions.length ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 10 },
    },
    { type: 'message_stop' },
  );
  return new Response(
    events
      .map((event) => 'event: ' + record(event).type + '\ndata: ' + JSON.stringify(event) + '\n\n')
      .join(''),
    {
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

function fixture(model: string, actions = false) {
  const requests: { body: Record<string, unknown>; beta: string }[] = [];
  const ask = createModelClient({
    env,
    selection: { provider: 'anthropic', model },
    fetch: async (_url, init) => {
      requests.push({
        body: record(JSON.parse(String(init?.body))),
        beta: new Headers(init?.headers).get('anthropic-beta') ?? '',
      });
      return stream(
        model,
        actions && requests.length === 1
          ? [
              { id: 'move', name: 'mouse_move', input: { coordinate: [23, 45] } },
              { id: 'frame', name: 'screenshot', input: {} },
            ]
          : [],
      );
    },
  });
  return { ask, requests };
}

for (const [model, version] of [
  ['claude-sonnet-5-5', 'computer_toolset_20260801'],
  ['claude-haiku-5-5', 'computer_toolset_20260801'],
  ['claude-opus-5-5', 'computer_toolset_20260801'],
  ['claude-sonnet-4-6', 'computer_20251124'],
  ['claude-haiku-4-5', 'computer_20250124'],
]) {
  test(model + ' sends only its supported desktop tool and headers', async () => {
    const { ask, requests } = fixture(model);
    await ask({
      system,
      tools: ready,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'OK' }] }],
    });
    const [{ body, beta }] = requests;
    assert.ok(Array.isArray(body.tools));
    const computers = body.tools
      .map(record)
      .filter((tool) => String(tool.type).startsWith('computer_'));
    assert.equal(computers.length, 1);
    assert.equal(computers[0].type, version);
    if (version === 'computer_toolset_20260801') {
      assert.doesNotMatch(beta, /computer-use-|fine-grained-tool-streaming/);
      assert.deepEqual(Object.keys(computers[0]).sort(), ['configs', 'type']);
      const configs = record(computers[0].configs);
      for (const name of ['hold_key', 'left_mouse_down', 'left_mouse_up', 'zoom'])
        assert.deepEqual(configs[name], { enabled: false });
    } else {
      assert.equal(computers[0].name, 'computer');
      assert.equal(computers[0].display_width_px, 1280);
      assert.equal(computers[0].display_height_px, 800);
      assert.ok(
        beta.includes(
          version === 'computer_20250124' ? 'computer-use-2025-01-24' : 'computer-use-2025-11-24',
        ),
      );
    }
  });
}

test('Sonnet desktop calls and image results round-trip after start_computer', async () => {
  const { ask, requests } = fixture('claude-sonnet-5-5', true);
  const messages: TranscriptMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'Start the desktop' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'start', name: 'start_computer', input: {} }],
      modelMessages: [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'start',
              type: 'function',
              function: { name: 'start_computer', arguments: '{}' },
            },
          ],
        },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'start', content: 'Ready' }] },
  ];
  const first = await ask({ system, messages, tools: ready });
  assert.deepEqual(first.content, [
    {
      type: 'tool_use',
      id: 'move',
      name: 'computer',
      input: { action: 'mouse_move', coordinate: [23, 45] },
    },
    { type: 'tool_use', id: 'frame', name: 'computer', input: { action: 'screenshot' } },
  ]);
  messages.push(
    { role: 'assistant', content: first.content, modelMessages: first.modelMessages },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'move', content: 'OK' },
        {
          type: 'tool_result',
          tool_use_id: 'frame',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: 'aW1hZ2U=' },
            },
          ],
        },
      ],
    },
  );
  await ask({ system, messages, tools: ready });
  const wire = requests[1].body.messages;
  assert.ok(Array.isArray(wire));
  const blocks = wire.flatMap((item) => {
    const parts = record(item).content;
    return Array.isArray(parts) ? parts.map(record) : [];
  });
  const calls = blocks.filter((b) => b.type === 'tool_use');
  const results = blocks.filter((b) => b.type === 'tool_result');
  assert.deepEqual(
    calls.map((b) => [b.name, b.toolset_name]),
    [
      ['start_computer', undefined],
      ['mouse_move', 'computer'],
      ['screenshot', 'computer'],
    ],
  );
  assert.deepEqual(calls[1].input, { coordinate: [23, 45] });
  assert.deepEqual(
    results.map((b) => [b.tool_use_id, b.toolset_name]),
    [
      ['start', undefined],
      ['move', 'computer'],
      ['frame', 'computer'],
    ],
  );
  assert.ok(Array.isArray(results[2].content));
  assert.equal(record(results[2].content[0]).type, 'image');
});

test('desktop diagnostic only proposes actions and rejects a trailing newline as a substitute for Enter', async () => {
  for (const newline of [true, false]) {
    const requests: Record<string, unknown>[] = [];
    const result = await diagnoseDesktopInput({
      env,
      fetch: async (_url, init) => {
        requests.push(record(JSON.parse(String(init?.body))));
        const blocks = [
          {
            id: 'p',
            name: 'type',
            input: { text: newline ? 'https://example.com/\n' : 'https://example.com/' },
          },
        ];
        if (!newline) blocks.push({ id: 'k', name: 'key', input: { text: 'Return' } });
        return stream('claude-sonnet-5-5', blocks);
      },
    });
    assert.equal(requests.length, 1);
    const [body] = requests;
    assert.ok(Array.isArray(body.tools));
    assert.deepEqual(
      body.tools.map((t) => record(t).type),
      ['computer_toolset_20260801'],
    );
    assert.match(JSON.stringify(body.system), /clipboard paste/);
    assert.deepEqual(result, { ok: !newline, pastedUrl: !newline, explicitReturn: !newline });
  }
});
