import test from 'node:test';
import assert from 'node:assert/strict';
import { workerRecovery } from '../src/recovery/worker.ts';
import { relay, WorkerRelayError } from '../src/worker-relay.ts';
import { OperationFailure } from '../src/recovery/operation-failure.ts';

void test('failed tool delivery preserves only structural diagnostics and never repeats the action', async () => {
  let calls = 0;
  const recovery = workerRecovery((op, input) =>
    relay('fixture', op, input, undefined, {
      env: { RELAY_URL: 'https://example.test' },
      request: async () => Response.json({ completed: false }),
    }),
  );
  await assert.rejects(
    recovery.run('tool:1:0', {}, async () => {
      calls++;
      throw new WorkerRelayError('http', 400, 'SECRET upstream response');
    }),
    (error: unknown) => {
      assert.ok(error instanceof OperationFailure);
      assert.deepEqual(error.details, {
        key: 'tool:1:0',
        stage: 'execution',
        kind: 'http',
        httpStatus: 400,
      });
      assert.doesNotMatch(JSON.stringify(error), /SECRET/);
      assert.doesNotMatch(error.message, /SECRET/);
      return true;
    },
  );
  assert.equal(calls, 1);
});

void test('a completed tool with an unsaved receipt is distinguished from a failed execution', async () => {
  let calls = 0;
  const recovery = workerRecovery(async (_op, input) => {
    if (input?.phase === 'complete') throw new WorkerRelayError('timeout');
    return relay('fixture', _op, input, undefined, {
      env: { RELAY_URL: 'https://example.test' },
      request: async () => Response.json({ completed: false }),
    });
  });
  await assert.rejects(
    recovery.run('tool:2:0', {}, async () => {
      calls++;
      return { saved: true };
    }),
    (error: unknown) => {
      assert.ok(error instanceof OperationFailure);
      assert.deepEqual(error.details, { key: 'tool:2:0', stage: 'receipt', kind: 'timeout' });
      return true;
    },
  );
  assert.equal(calls, 1);
});

void test('an unconfirmed tool call logs its call ID so worker and web service logs can be joined', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const recovery = workerRecovery((op, input) =>
    relay('fixture', op, input, undefined, {
      env: { RELAY_URL: 'https://example.test' },
      request: async () => Response.json({ completed: false }),
    }),
  );
  const call = { type: 'tool_use', id: 'toolu_01Abc', name: 'call_connector_tool', input: { args: { query: 'SECRET' } } };
  await assert.rejects(
    recovery.run('tool:3:0', call, async () => {
      throw new WorkerRelayError('timeout');
    }),
    OperationFailure,
  );
  const lines = warn.mock.calls.map((entry) => String(entry.arguments[0]));
  const line = lines.find((text) => text.includes('"operation-unconfirmed"'));
  assert.ok(line, 'an unconfirmed operation is logged');
  assert.deepEqual(JSON.parse(line), {
    event: 'operation-unconfirmed',
    key: 'tool:3:0',
    stage: 'execution',
    kind: 'timeout',
    callId: 'toolu_01Abc',
    toolName: 'call_connector_tool',
  });
  assert.doesNotMatch(lines.join('\n'), /SECRET/);
});
