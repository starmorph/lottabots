import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelClient } from '../src/providers/model.ts';
import type { ModelInput } from '../shared/contracts/model.ts';
import { record } from '../shared/contracts/validation.ts';

const secret = 'SECRET provider body or callback cause';
const env = {
  MODEL_PROVIDER: 'openai',
  MODEL_AUTH_MODE: 'workload-identity',
  RENDER: 'true',
  OPENAI_IDENTITY_PROVIDER_ID: 'idp_fixture',
  OPENAI_SERVICE_ACCOUNT_ID: 'svc_fixture',
  OPENAI_IDENTITY_TOKEN_FILE: '/fake/projected/token',
};
const input: ModelInput = {
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect the repository.' }] }],
  system: 'Help.',
  tools: [],
};
const message = {
  type: 'message',
  id: 'msg_fixture',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'Complete answer.', annotations: [] }],
};
function response(status = 'completed', reason?: string, output: unknown[] = [message]) {
  return new Response(
    `data: ${JSON.stringify({
      type: `response.${status}`,
      response: {
        id: 'resp_fixture',
        model: 'gpt-6.1-sol',
        status,
        output,
        ...(reason ? { incomplete_details: { reason } } : {}),
        usage: { input_tokens: 80, output_tokens: 4096, total_tokens: 4176 },
      },
    })}\n\n`,
    { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_fixture' } },
  );
}
function client(fetch: typeof globalThis.fetch) {
  return createModelClient({
    env,
    credentials: {
      getHeaders: async () => ({ authorization: 'Bearer fixture' }),
      invalidate() {},
    },
    fetch,
  });
}

for (const delivery of ['http', 'error-event', 'response-failed'] as const) {
  void test(`OpenAI quota exhaustion via ${delivery} is sanitized and distinguished from transient stream/rate failures`, async () => {
    let calls = 0;
    const reports: unknown[] = [];
    const error = { type: 'insufficient_quota', code: 'project_spend_limit_exceeded', message: secret };
    const model = client(async () => {
      calls++;
      if (delivery === 'http') return Response.json({ error }, { status: 429 });
      const wire = delivery === 'error-event'
        ? `event: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n`
        : `data: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error, output: [] } })}\n\n`;
      return new Response(wire, { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_quota' } });
    });
    await assert.rejects(model({ ...input, onDiagnostic: (value) => { reports.push(value); } }), (failure: unknown) => {
      assert.ok(failure instanceof Error);
      assert.equal(record(failure).kind, 'quota');
      assert.match(failure.message, /billing|quota/i);
      assert.doesNotMatch(failure.stack ?? '', /SECRET/);
      return true;
    });
    assert.equal(calls, 1);
    assert.equal(record(reports.at(-1)).providerCode, 'project_spend_limit_exceeded');
    assert.doesNotMatch(JSON.stringify(reports), /SECRET/);
  });
}

for (const [reason, kind] of [
  ['max_output_tokens', 'output_limit'],
  ['content_filter', 'content_filter'],
] as const) {
  void test(`real TanStack response.incomplete preserves ${reason} as a typed sanitized failure`, async () => {
    let calls = 0;
    const model = client(async () => {
      calls++;
      return response('incomplete', reason);
    });
    await assert.rejects(model(input), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'ModelRequestError');
      assert.equal(record(error).kind, kind);
      assert.equal(record(record(error).usage).outputTokens, 4096);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(calls, 1);
  });
}

void test('real TanStack stream without terminal completion reports stream failure', async () => {
  const model = client(
    async () =>
      new Response(
        'data: {"type":"response.created","response":{"id":"resp_fixture","model":"gpt-6.1-sol","status":"in_progress","output":[]}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  await assert.rejects(model(input), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(record(error).kind, 'stream');
    return true;
  });
});

void test('real TanStack completed tool with invalid JSON fails parsing without yielding executable input', async () => {
  const model = client(async () =>
    response('completed', undefined, [
      {
        type: 'function_call',
        id: 'fc_fixture',
        call_id: 'call_fixture',
        name: 'run_command',
        arguments: '{INVALID',
        status: 'completed',
      },
    ]),
  );
  await assert.rejects(model(input), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(record(error).kind, 'parse');
    assert.doesNotMatch(error.message, /INVALID/);
    return true;
  });
});

void test('HTTP failures retain safe status and request ID without the provider body or cause', async () => {
  const model = client(async () =>
    Response.json(
      { error: { message: secret } },
      { status: 429, headers: { 'x-request-id': 'req_fixture' } },
    ),
  );
  await assert.rejects(model(input), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(record(error).kind, 'http');
    assert.equal(record(error).httpStatus, 429);
    assert.equal(record(error).requestId, 'req_fixture');
    assert.doesNotMatch(error.stack ?? '', /SECRET/);
    assert.equal(error.cause, undefined);
    return true;
  });
});

for (const [upstream, kind] of [
  [new TypeError(secret), 'transport'],
  [new DOMException(secret, 'TimeoutError'), 'timeout'],
] as const) {
  void test(`a provider ${kind} failure survives the SDK error translation without its cause`, async () => {
    const model = client(async () => {
      throw upstream;
    });
    await assert.rejects(model(input), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(record(error).kind, kind);
      assert.equal(record(record(error).usage).known, false);
      assert.doesNotMatch(error.stack ?? '', /SECRET/);
      assert.equal(error.cause, undefined);
      return true;
    });
  });
}

void test('stream failure diagnostics retain only their structural classification', async () => {
  const reports: unknown[] = [];
  const model = client(async () => response('incomplete', 'max_output_tokens'));
  await assert.rejects(
    model({
      ...input,
      onDiagnostic: (value) => {
        reports.push(value);
      },
    }),
  );
  assert.equal(record(reports[0]).code, 'model_output_limit');
  assert.equal(record(reports[0]).requestId, 'req_fixture');
  assert.equal(record(reports[0]).failure, undefined);
});

for (const callback of ['onTextDelta'] as const) {
  void test(`a failed ${callback} callback cannot discard a completed provider response`, async () => {
    let calls = 0,
      callbacks = 0;
    const model = client(async () => {
      calls++;
      return response();
    });
    const result = await model({
      ...input,
      [callback]: async () => {
        callbacks++;
        throw new Error(secret);
      },
    });
    assert.equal(result.content[0]?.type, 'text');
    assert.deepEqual(result.content, [{ type: 'text', text: 'Complete answer.' }]);
    assert.equal(calls, 1);
    assert.equal(callbacks, 1);
  });
}

for (const status of ['completed', 'incomplete']) {
  void test(`failed accounting on a ${status} response remains blocking without regenerating or repeating its callback`, async () => {
    let calls = 0,
      callbacks = 0;
    const model = client(async () => {
      calls++;
      return response(status, status === 'incomplete' ? 'max_output_tokens' : undefined);
    });
    await assert.rejects(
      model({
        ...input,
        onUsage: async () => {
          callbacks++;
          throw new Error(secret);
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(record(error).kind, 'callback');
        assert.equal(record(record(error).usage).outputTokens, 4096);
        assert.doesNotMatch(error.stack ?? '', /SECRET/);
        assert.equal(error.cause, undefined);
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.equal(callbacks, 1);
  });
}

for (const [reason, kind] of [
  ['max_tokens', 'output_limit'],
  ['refusal', 'content_filter'],
  ['model_context_window_exceeded', 'context_limit'],
] as const) {
  void test(`Anthropic ${reason} is classified through the real SDK stream`, async () => {
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'msg_fixture',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 80, output_tokens: 0 },
        },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: reason, stop_sequence: null },
        usage: { output_tokens: 4096 },
      },
      { type: 'message_stop' },
    ];
    const model = createModelClient({
      env: { MODEL_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'fixture' },
      credentials: {
        getHeaders: async () => ({ authorization: 'Bearer fixture' }),
        invalidate() {},
      },
      fetch: async () =>
        new Response(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    await assert.rejects(model(input), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(record(error).kind, kind);
      assert.equal(record(record(error).usage).outputTokens, 4096);
      return true;
    });
  });
}

void test('a failed native search activity callback preserves the complete response without dispatching search again', async () => {
  let calls = 0,
    callbacks = 0;
  const model = client(async () => {
    calls++;
    return response('completed', undefined, [
      {
        type: 'web_search_call',
        id: 'ws_fixture',
        status: 'completed',
        action: { type: 'search', query: 'example' },
      },
      message,
    ]);
  });
  const result = await model({
    ...input,
    tools: [{ name: 'web_search', type: 'provider_web_search' }],
    onToolActivity: async () => {
      callbacks++;
      throw new Error(secret);
    },
  });
  assert.deepEqual(result.content, [{ type: 'text', text: 'Complete answer.' }]);
  assert.equal(calls, 1);
  assert.equal(callbacks, 1);
});

void test('explicit bounded output token budget reaches the provider without changing the default', async () => {
  const limits: unknown[] = [];
  const model = client(async (_url, init) => {
    assert.ok(typeof init?.body === 'string');
    const value: unknown = JSON.parse(init.body);
    limits.push(record(value).max_output_tokens);
    return response();
  });
  await model(input);
  await model({ ...input, maxOutputTokens: 16384 });
  await assert.rejects(model({ ...input, maxOutputTokens: 16385 }));
  assert.deepEqual(limits, [4096, 16384]);
});
