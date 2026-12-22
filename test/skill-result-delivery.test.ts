import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executeBotTask } from '../src/task-worker.ts';
import { relay } from '../src/worker-relay.ts';
import { SkillExecutionError } from '../src/skills/runner.ts';
import { record } from '../shared/contracts/validation.ts';

const secret = 'SECRET upstream credential and URL';
const env = { RELAY_URL: 'https://relay.example', BRIDGE_SECRET: 'fixture-secret' };
type Failure =
  | 'network'
  | 'response-loss'
  | 'timeout'
  | 'http-403'
  | 'downgraded-404'
  | 'always-network'
  | 'execution';

function fixture(failure: Failure, acknowledgementVersion?: 1) {
  const taskId = randomUUID();
  const acknowledgements: Record<string, unknown>[] = [];
  const acknowledgementOps: string[] = [];
  const uncertainOps: string[] = [];
  const uncertain: Record<string, unknown>[] = [];
  const finishes: Record<string, unknown>[] = [];
  const waits: number[] = [];
  let executions = 0,
    turns = 0,
    stopped = false,
    commits = 0;
  let committed: string | undefined;
  const result = { stdout: 'Repository read completed.', stderr: '', exitCode: 0, outputs: [] };
  const request: typeof globalThis.fetch = async (url, init) => {
    assert.ok(typeof url === 'string');
    assert.ok(typeof init?.body === 'string');
    const op = new URL(url).pathname.split('/').at(-1);
    const parsed: unknown = JSON.parse(init.body);
    const input = record(parsed);
    if (op === 'finish') finishes.push(input);
    if (op === 'context')
      return Response.json({
        mode: 'agent',
        stopped,
        epoch: 0,
        enabledTools: ['skills_run'],
        workspace: { ready: true, stopped },
        desktop: null,
      });
    if (op === 'skill-start')
      return Response.json({
        completed: false,
        ...(acknowledgementVersion === undefined ? {} : { acknowledgementVersion }),
      });
    if (op === 'skill-input')
      return Response.json({
        sandboxId: 'sbx-fixture',
        operation: { name: 'run_command', args: { command: 'printf repository' } },
        skills: [],
        attachments: [],
      });
    if (op !== 'skill-finish' && op !== 'skill-result-v1') return Response.json({ ok: true });
    if (input.uncertain === true) {
      uncertainOps.push(op);
      uncertain.push(input);
      stopped = true;
      return Response.json({ ignored: true });
    }
    acknowledgements.push(input);
    acknowledgementOps.push(op);
    if (failure === 'downgraded-404' && op === 'skill-result-v1')
      return Response.json({ error: 'Unknown operation' }, { status: 404 });
    if (failure === 'http-403') return Response.json({ error: secret }, { status: 403 });
    if (failure === 'always-network' || (failure === 'network' && acknowledgements.length === 1))
      throw new TypeError(secret);
    if (failure === 'timeout' && acknowledgements.length === 1)
      throw new DOMException(secret, 'TimeoutError');
    // The fake receiver persists once and requires exactly the same fenced result on replay.
    const body = JSON.stringify(input);
    if (committed === undefined) {
      committed = body;
      commits++;
    } else assert.equal(body, committed);
    if (failure === 'response-loss' && acknowledgements.length === 1)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError(secret));
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    return Response.json(result);
  };
  const run = () =>
    executeBotTask({
      taskId,
      attemptId: 'attempt-fixture',
      request: (op, input) => relay(`tasks/${taskId}`, op, input, undefined, { env, request }),
      wait: async (ms) => {
        waits.push(ms);
      },
      skillExecutor: async () => {
        executions++;
        if (failure === 'execution')
          throw new SkillExecutionError('command stream', { httpStatus: 503 });
        return result;
      },
      modelRequest: async () =>
        turns++ === 0
          ? {
              content: [
                {
                  type: 'tool_use',
                  name: 'run_command',
                  id: 'read-repository',
                  input: { command: 'printf repository' },
                },
              ],
              stop_reason: 'tool_use',
            }
          : { content: [{ type: 'text', text: 'Repository inspected.' }], stop_reason: 'end_turn' },
    });
  return {
    run,
    acknowledgements,
    acknowledgementOps,
    uncertainOps,
    uncertain,
    finishes,
    waits,
    state: () => ({ executions, turns, stopped, commits }),
  };
}

for (const failure of ['network', 'response-loss', 'timeout'] as const) {
  void test(`confirmed skill result survives ${failure} without repeating execution or stopping the sandbox`, async () => {
    const f = fixture(failure, 1);
    assert.equal((await f.run()).text, 'Repository inspected.');
    assert.deepEqual(f.state(), { executions: 1, turns: 2, stopped: false, commits: 1 });
    assert.equal(f.acknowledgements.length, 2);
    assert.deepEqual(f.acknowledgementOps, ['skill-result-v1', 'skill-result-v1']);
    assert.deepEqual(f.acknowledgements[1], f.acknowledgements[0]);
    assert.equal(f.waits.length, 1);
    assert.deepEqual(f.uncertain, []);
  });
}

void test('result acknowledgement retries stop after three attempts without claiming execution uncertainty', async () => {
  const f = fixture('always-network', 1);
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /SECRET/);
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(f.acknowledgements.length, 3);
  assert.deepEqual(f.acknowledgementOps, ['skill-result-v1', 'skill-result-v1', 'skill-result-v1']);
  assert.equal(f.waits.length, 2);
  assert.deepEqual(f.uncertain, []);
  assert.deepEqual(f.state(), { executions: 1, turns: 1, stopped: false, commits: 0 });
  assert.equal(f.finishes.length, 1);
  assert.deepEqual(f.finishes[0]?.resultAcknowledgementFailure, { callId: 'read-repository' });
});

void test('authorization rejection is not retried and preserves only safe acknowledgement diagnostics', async () => {
  const f = fixture('http-403', 1);
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof Error);
    const info = record(error);
    assert.equal(info.stage, 'result acknowledgement');
    assert.equal(info.exitCode, 0);
    assert.equal(info.httpStatus, 403);
    assert.doesNotMatch(error.message + error.stack, /SECRET/);
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(f.acknowledgements.length, 1);
  assert.deepEqual(f.acknowledgementOps, ['skill-result-v1']);
  assert.deepEqual(f.waits, []);
  assert.deepEqual(f.uncertain, []);
  assert.deepEqual(f.state(), { executions: 1, turns: 1, stopped: false, commits: 0 });
  assert.equal(f.finishes.length, 1);
  assert.deepEqual(f.finishes[0]?.resultAcknowledgementFailure, {
    callId: 'read-repository',
    httpStatus: 403,
  });
});

void test('an older server without acknowledgement capability never receives a retried result', async () => {
  const f = fixture('network');
  await assert.rejects(f.run());
  assert.equal(f.acknowledgements.length, 1);
  assert.deepEqual(f.acknowledgementOps, ['skill-finish']);
  assert.deepEqual(f.waits, []);
  assert.deepEqual(f.uncertain, []);
  assert.deepEqual(f.state(), { executions: 1, turns: 1, stopped: false, commits: 0 });
});

void test('unknown command execution still reports uncertainty once and stops the sandbox', async () => {
  const f = fixture('execution', 1);
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof SkillExecutionError);
    assert.equal(error.stage, 'command stream');
    return true;
  });
  assert.equal(f.acknowledgements.length, 0);
  assert.equal(f.uncertain.length, 1);
  assert.deepEqual(f.uncertainOps, ['skill-finish']);
  assert.equal(f.uncertain[0]?.failureStage, 'command stream');
  assert.deepEqual(f.waits, []);
  assert.deepEqual(f.state(), { executions: 1, turns: 1, stopped: true, commits: 0 });
  assert.equal(f.finishes.length, 1);
  assert.equal(f.finishes[0]?.resultAcknowledgementFailure, undefined);
});

void test('a downgraded receiver cannot silently accept a result through the legacy endpoint', async () => {
  const f = fixture('downgraded-404', 1);
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(record(error).httpStatus, 404);
    return true;
  });
  assert.deepEqual(f.acknowledgementOps, ['skill-result-v1']);
  assert.equal(f.acknowledgements.length, 1);
  assert.deepEqual(f.waits, []);
  assert.deepEqual(f.uncertain, []);
  assert.deepEqual(f.state(), { executions: 1, turns: 1, stopped: false, commits: 0 });
  assert.deepEqual(f.finishes[0]?.resultAcknowledgementFailure, {
    callId: 'read-repository',
    httpStatus: 404,
  });
});
