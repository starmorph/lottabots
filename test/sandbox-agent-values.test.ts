import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelClient } from '../src/providers/model.ts';
import { encodeRecoveryPayload } from '../shared/contracts/recovery-payload.ts';
import {
  actionResult,
  agentMessages,
  agentState,
  checkpoint,
  modelResult,
  toolRequest,
  toolResult,
  toolUse,
} from '../shared/contracts/agent-values.ts';

const replay = {
  role: 'assistant',
  content: 'Looking',
  id: 'message-1',
  thinking: [
    { content: 'private reasoning', signature: '  opaque+/=signature\n', redacted: false },
  ],
  toolCalls: [
    {
      id: 'call-1',
      type: 'function',
      function: { name: 'computer', arguments: '{"x":1}' },
      metadata: { thoughtSignature: 'signed-byte-string' },
    },
  ],
  blockOrder: [
    { type: 'thinking', index: 0 },
    { type: 'text', length: 7 },
    { type: 'tool-call', id: 'call-1' },
  ],
  metadata: {
    geminiParts: [
      { functionCall: { name: 'computer', args: { x: 1 } }, thoughtSignature: 'signature' },
    ],
    openai: { encrypted_content: 'encrypted+/=' },
  },
};

test('actual OpenAI adapter timestamps survive agent RPC and durable replay decoding', async () => {
  const client = createModelClient({
    env: {
      MODEL_PROVIDER: 'openai',
      MODEL_AUTH_MODE: 'workload-identity',
      RENDER: 'true',
      OPENAI_IDENTITY_PROVIDER_ID: 'idp_fake',
      OPENAI_SERVICE_ACCOUNT_ID: 'svc_fake',
      OPENAI_IDENTITY_TOKEN_FILE: '/fake/projected/token',
    },
    credentials: { getHeaders: async () => ({ Authorization: 'Bearer fixture' }), invalidate() {} },
    fetch: async () =>
      new Response(
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_fixture',
            model: 'gpt-6.1-sol',
            status: 'completed',
            output: [
              {
                type: 'message',
                id: 'msg_fixture',
                role: 'assistant',
                status: 'completed',
                content: [
                  { type: 'output_text', text: 'Hello from the provider', annotations: [] },
                ],
              },
            ],
            usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
          },
        })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  });
  const response = await client({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    system: 'Help the user.',
    tools: [],
  });
  assert.ok(response.modelMessages?.[0]?.createdAt instanceof Date);
  const wire: unknown = JSON.parse(JSON.stringify(response));
  const decoded = modelResult(wire);
  assert.ok(decoded.modelMessages?.[0]?.createdAt instanceof Date);
  assert.deepEqual(decoded, response);
  const messages = [
    { role: 'assistant', content: decoded.content, modelMessages: decoded.modelMessages },
  ];
  const journal = encodeRecoveryPayload({
    phase: 'checkpoint',
    checkpoint: { turn: 1, attachmentsLoaded: true, messages },
  });
  const stored: unknown = JSON.parse(journal);
  assert.ok(stored && typeof stored === 'object' && 'checkpoint' in stored);
  const recovered = checkpoint(stored.checkpoint);
  assert.ok(recovered?.messages[0]?.modelMessages?.[0]?.createdAt instanceof Date);
  assert.deepEqual(recovered?.messages, messages);
});

test('provider timestamp decoding rejects malformed wire dates', () => {
  for (const createdAt of [
    'not-a-date',
    '2026-02-30T00:00:00.000Z',
    '2026-11-13',
    1794568209741,
    null,
  ]) {
    assert.throws(() =>
      modelResult({
        content: [],
        stop_reason: 'end_turn',
        modelMessages: [{ ...replay, createdAt }],
      }),
    );
  }
});

test('agent wire decoders preserve signed provider replay and nested screenshot results', () => {
  const messages = [
    { role: 'assistant', content: [{ type: 'text', text: 'Looking' }], modelMessages: [replay] },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call-1',
          preserveImage: true,
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/fixture' },
            },
          ],
        },
      ],
    },
  ];
  assert.deepEqual(agentMessages(messages), messages);
  assert.deepEqual(checkpoint({ turn: 1, attachmentsLoaded: true, messages }), {
    turn: 1,
    attachmentsLoaded: true,
    messages,
  });
  assert.equal(checkpoint(null), null);
  const response = {
    content: [{ type: 'text', text: 'Looking' }],
    modelMessages: [replay],
    stop_reason: 'end_turn',
    usage: { known: true, inputTokens: 1, outputTokens: 2, totalTokens: 3 },
  };
  assert.deepEqual(modelResult(response), response);
});

test('agent state decoder retains task profile and recovery identity but excludes unrelated host fields', () => {
  const modelConfiguration = {
    provider: 'openai',
    model: 'gpt-6.1-sol',
    protocolVersion: 1,
    executionProfile: {
      version: 1,
      tools: 'shared-v1',
      adapterVersion: 1,
      coding: 'builtin-v1',
      search: 'brave-v1',
      qualificationId: 'a'.repeat(64),
    },
  };
  const state = {
    mode: 'agent',
    stopped: false,
    epoch: 3,
    taskId: 'task',
    prompt: 'hello',
    enabledTools: ['computer'],
    bot: { id: 'bot', name: 'Bot', instructions: '', debugEnabled: true },
    task: {
      id: 'task',
      modelConfiguration,
      recovery: {
        version: 1,
        status: 'active',
        revision: 2,
        turn: 1,
        resumeCount: 0,
        operations: 3,
        bytes: 1024,
        pending: null,
        modelConfiguration,
      },
      replyTo: { id: 'quoted', kind: 'assistant', content: 'prior response', reactions: ['👍'] },
    },
    workspace: { ready: true, stopped: false, sandboxId: 'sbx-test' },
    desktop: null,
    attachments: [{ id: 'artifact', name: 'file.pdf' }],
    teammates: [{ id: 'friend', name: 'Friend' }],
    history: [{ content: 'hello' }],
    skills: [],
    notes: [],
    connectorTools: [],
    routines: { automaticRunsEnabled: true },
    codingAgent: 'builtin',
    sandboxCredentials: [
      { id: 'credential', domain: 'api.example.com', methods: ['GET'], paths: ['/me'] },
    ],
    recentCommandResults: [
      { taskId: 'task', resultId: 'result', digest: 'a'.repeat(64), callId: 'call' },
    ],
  };
  const wireState: unknown = JSON.parse(JSON.stringify({ ...state, hostOnly: 'omit' }));
  assert.deepEqual(agentState(wireState), state);
  assert.throws(() => agentState({ ...state, epoch: -1 }), /Invalid sandbox agent value/);
  assert.throws(() =>
    agentState({
      ...state,
      task: { id: 'task', modelConfiguration: { ...modelConfiguration, protocolVersion: 2 } },
    }),
  );
});

test('agent decoders reject malformed nested values before use', () => {
  for (const value of [
    null,
    [],
    { name: 'run_command', args: [], callId: 'call' },
    { name: 'run_command', args: {}, callId: 1 },
    { name: 'run_command', args: {}, callId: 'call', epoch: 0.5 },
  ])
    assert.throws(() => toolRequest(value));
  assert.throws(() =>
    toolUse({ type: 'tool_use', id: 'c', name: 'computer', input: {}, computerProtocol: 'other' }),
  );
  assert.throws(() =>
    toolResult({
      modelContent: [
        { type: 'image', source: { type: 'url', data: 'x', media_type: 'image/png' } },
      ],
    }),
  );
  assert.throws(() => toolResult({ isError: 'yes' }));
  assert.throws(() => actionResult({ jpeg: 123 }));
  assert.throws(() => checkpoint({ turn: 41, messages: [], attachmentsLoaded: true }));
  assert.throws(() =>
    modelResult({ stop_reason: 'end_turn', content: [{ type: 'text', text: {} }] }),
  );
  assert.throws(() =>
    modelResult({ stop_reason: 'end_turn', content: [], usage: { known: true, inputTokens: -1 } }),
  );
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => toolResult(cyclic));
});

test('provider replay validates envelope while preserving opaque metadata', () => {
  const response = (modelMessages: unknown) => ({
    content: [],
    stop_reason: 'tool_use',
    modelMessages,
  });
  assert.throws(() => modelResult(response([{ ...replay, role: 'system' }])));
  assert.throws(() =>
    modelResult(response([{ ...replay, thinking: [{ content: 'x', signature: 123 }] }])),
  );
  assert.throws(() =>
    modelResult(
      response([
        {
          ...replay,
          toolCalls: [{ id: 'c', type: 'function', function: { name: 'run', arguments: {} } }],
        },
      ]),
    ),
  );
  assert.throws(() =>
    modelResult(response([{ ...replay, blockOrder: [{ type: 'thinking', index: -1 }] }])),
  );
  const imageReplay = {
    role: 'user',
    content: [{ type: 'image', source: { type: 'data', value: 'base64', mimeType: 'image/png' } }],
  };
  assert.deepEqual(modelResult(response([imageReplay])).modelMessages, [imageReplay]);
});

test('tool and action results retain durable references without admitting non-JSON values', () => {
  const result = {
    stdout: 'preview',
    outputReference: { resultId: 'r', digest: 'd', captureComplete: false },
    modelContent: [{ type: 'text', text: 'done' }],
  };
  assert.deepEqual(toolResult(result), result);
  assert.deepEqual(actionResult({ jpeg: 'base64', text: 'ok', unknown: 4 }), {
    jpeg: 'base64',
    text: 'ok',
  });
  assert.throws(() => toolResult({ callback() {} }));
  assert.throws(() =>
    agentMessages([
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: 4 }] },
    ]),
  );
});
