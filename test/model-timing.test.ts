import test from 'node:test';
import assert from 'node:assert/strict';
import {
  markModelTiming,
  withModelTiming,
  type ModelTimingRecord,
} from '../src/providers/model-timing.ts';
import { createModelClient } from '../src/providers/model.ts';
import { record } from '../shared/contracts/validation.ts';

const taskId = '9378619f-729b-4154-be8d-b65d7106c06e';
void test('timing separates auth delay from upstream TTFT and allows only bounded metadata', async () => {
  let time = 0;
  const logs: ModelTimingRecord[] = [];
  const result = await withModelTiming(
    { enabled: true, provider: 'openai', taskId },
    async () => {
      time = 5;
      markModelTiming('credentials_start');
      time = 305;
      markModelTiming('credentials_end');
      time = 310;
      markModelTiming('request_start');
      time = 350;
      markModelTiming('response_headers');
      time = 510;
      markModelTiming('first_text');
      time = 700;
      markModelTiming('first_text');
      time = 900;
      return 'private model output';
    },
    { clock: () => time, sink: (value) => logs.push(value) },
  );
  assert.equal(result, 'private model output');
  assert.deepEqual(logs, [
    {
      event: 'model_timing',
      provider: 'openai',
      taskId,
      preparationMs: 5,
      credentialMs: 300,
      requestStartMs: 310,
      responseHeadersMs: 40,
      firstTextMs: 200,
      totalMs: 900,
    },
  ]);
});

void test('concurrent requests keep clocks, stages and identifiers private to each request', async () => {
  const logs: ModelTimingRecord[] = [];
  const gate = Promise.withResolvers<void>();
  let a = 0,
    b = 100;
  const first = withModelTiming(
    { enabled: true, provider: 'openai', taskId },
    async () => {
      a = 10;
      markModelTiming('request_start');
      await gate.promise;
      a = 50;
      markModelTiming('first_text');
    },
    { clock: () => a, sink: (r) => logs.push(r) },
  );
  await withModelTiming(
    { enabled: true, provider: 'anthropic', taskId: 'not-a-UUID SECRET' },
    async () => {
      b = 120;
      markModelTiming('request_start');
      b = 140;
      markModelTiming('first_text');
      gate.resolve();
    },
    { clock: () => b, sink: (r) => logs.push(r) },
  );
  await first;
  assert.equal(logs.find((r) => r.provider === 'openai')?.firstTextMs, 40);
  assert.equal(logs.find((r) => r.provider === 'anthropic')?.firstTextMs, 20);
  assert.equal(logs.find((r) => r.provider === 'anthropic')?.taskId, undefined);
  assert.ok(!JSON.stringify(logs).includes('SECRET'));
});

void test('disabled and unrecognized provider observations perform no observation', async () => {
  for (const options of [
    { enabled: false, provider: 'openai' },
    { enabled: true, provider: 'SECRET' },
  ]) {
    let clockCalls = 0,
      sinkCalls = 0;
    await withModelTiming(
      options,
      async () => {
        markModelTiming('request_start');
      },
      {
        clock: () => {
          clockCalls++;
          return 0;
        },
        sink: () => {
          sinkCalls++;
        },
      },
    );
    assert.equal(clockCalls, 0);
    assert.equal(sinkCalls, 0);
  }
});

void test('observer failures preserve the exact result or thrown error', async () => {
  const original = new Error('private failure');
  const observer = {
    clock: () => {
      throw new Error('clock');
    },
    sink: () => {
      throw new Error('sink');
    },
  };
  assert.equal(
    await withModelTiming(
      { enabled: true, provider: 'openai' },
      async () => {
        markModelTiming('first_text');
        return original;
      },
      observer,
    ),
    original,
  );
  await assert.rejects(
    withModelTiming(
      { enabled: true, provider: 'openai' },
      async () => {
        throw original;
      },
      observer,
    ),
    (error) => error === original,
  );
});

void test('timing bounds large durations and omits invalid clocks', async () => {
  let time = 0;
  const logs: ModelTimingRecord[] = [];
  await withModelTiming(
    { enabled: true, provider: 'openai' },
    async () => {
      markModelTiming('request_start');
      time = Infinity;
      markModelTiming('response_headers');
      time = 9_000_000;
      markModelTiming('first_text');
    },
    { clock: () => time, sink: (r) => logs.push(r) },
  );
  assert.equal(logs[0]?.firstTextMs, 3_600_000);
  assert.equal(logs[0]?.totalMs, 3_600_000);
  assert.equal(logs[0]?.responseHeadersMs, undefined);
});

void test('real SDK timing records first text before UI callback and never enters public diagnostics', async (t) => {
  const logs: unknown[] = [];
  t.mock.method(console, 'info', (line: string) => logs.push(JSON.parse(line)));
  const diagnostics: unknown[] = [];
  const env = {
    MODEL_PROVIDER: 'openai',
    MODEL_AUTH_MODE: 'workload-identity',
    RENDER: 'true',
    OPENAI_IDENTITY_PROVIDER_ID: 'fixture',
    OPENAI_SERVICE_ACCOUNT_ID: 'fixture',
    OPENAI_IDENTITY_TOKEN_FILE: '/fixture',
    MODEL_TIMING_ENABLED: 'true',
  };
  const client = createModelClient({
    env,
    credentials: { getHeaders: async () => ({ authorization: 'Bearer SECRET' }), invalidate() {} },
    fetch: async () =>
      new Response(
        `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_fixture', model: 'gpt-6.1-sol', status: 'completed', output: [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'SECRET output', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  });
  let callbackFinished = false;
  const result = await client({
    taskId,
    system: 'SECRET system',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'SECRET prompt' }] }],
    tools: [],
    onTextDelta: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      callbackFinished = true;
      throw new Error('SECRET UI failure');
    },
    onDiagnostic: async (d) => {
      diagnostics.push(d);
    },
  });
  assert.equal(result.stop_reason, 'end_turn');
  assert.equal(callbackFinished, true);
  assert.equal(logs.length, 1);
  const timing = record(logs[0]);
  assert.equal(timing.event, 'model_timing');
  assert.equal(timing.taskId, taskId);
  assert.equal(typeof timing.firstTextMs, 'number');
  assert.equal(typeof timing.totalMs, 'number');
  assert.ok(
    Number(timing.totalMs) - Number(timing.requestStartMs) - Number(timing.firstTextMs) >= 40,
  );
  assert.ok(!JSON.stringify(logs).includes('SECRET'));
  for (const d of diagnostics) assert.ok(!('firstTextMs' in record(d)));
  const enabledLogs = logs.length;
  env.MODEL_TIMING_ENABLED = 'false';
  // Client snapshots env through providerEnvironment; construct a disabled client separately.
  const disabled = createModelClient({
    env,
    credentials: { getHeaders: async () => ({}), invalidate() {} },
    fetch: async () => new Response('{}', { status: 401 }),
  });
  await assert.rejects(disabled({ system: '', messages: [], tools: [] }));
  assert.equal(logs.length, enabledLogs);
});
