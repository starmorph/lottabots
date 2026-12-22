import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AgentOptions, AgentState } from '../shared/contracts/model.ts';
import type { WorkerCall, WorkerResponses } from '../src/recovery/protocol.ts';
import { executeBotTask } from '../src/task-worker.ts';
import { ModelRequestError } from '../src/providers/model-failure.ts';
import { OperationFailure } from '../src/recovery/operation-failure.ts';
import { WorkerRelayError } from '../src/worker-relay.ts';

const ready: AgentState = {
  mode: 'agent',
  stopped: false,
  epoch: 1,
  enabledTools: [],
  desktop: null,
  workspace: { ready: true, stopped: false, sandboxId: 'sbx-agentworker' },
};
type Operation = keyof WorkerResponses;
function fixture({
  context = () => ready,
  before = async () => {},
  settled,
  bootstrap,
}: {
  context?: () => AgentState;
  before?: (operation: Operation) => Promise<void>;
  settled?: WorkerResponses['claim']['settled'];
  bootstrap?: unknown;
} = {}) {
  const calls: { operation: Operation; input: Record<string, unknown> }[] = [];
  const replies: WorkerResponses = {
    claim: settled ? { settled } : {},
    context: ready,
    action: {},
    event: {},
    tool: {},
    computer: {},
    workspace: {},
    'agent-workspace': {},
    'skill-start': {},
    'skill-start-v2': {},
    'skill-input': {
      sandboxId: 'sbx-agentworker',
      operation: { name: 'run_command', args: {} },
      skills: [],
      attachments: [],
    },
    'skill-finish': {},
    'skill-result-v1': {},
    'skill-result-v2': { stored: true, resultId: 'unused', digest: 'unused', applied: true },
    'coding-authorize': { authorized: true },
    finish: {},
    recovery: {},
    'recovery-v2': {},
    'recovery-v3': {},
    'usage-v2': {},
  };
  if (bootstrap !== undefined) Object.assign(replies.claim, { agentBootstrap: bootstrap });
  const request: WorkerCall = async (operation, input = {}) => {
    calls.push({ operation, input });
    await before(operation);
    if (operation === 'context') replies.context = context();
    return replies[operation];
  };
  const modelRequest: AgentOptions['modelRequest'] = async () => {
    throw new Error('The host agent loop must not run');
  };
  return {
    calls,
    modelRequest,
    options: {
      taskId: randomUUID(),
      attemptId: randomUUID(),
      request,
      modelRequest,
      wait: async () => {},
    },
  };
}

test('sandbox task keeps one worker identity from claim through startup, execution, and finish', async () => {
  let observations = 0;
  const f = fixture({
    context: () =>
      ++observations === 1 ? { ...ready, workspace: { ready: false, stopped: false } } : ready,
  });
  let executions = 0;
  const result = await executeBotTask({
    ...f.options,
    agentExecutor: async (options, sandboxId) => {
      executions++;
      assert.equal(sandboxId, 'sbx-agentworker');
      assert.equal(options.modelRequest, f.modelRequest);
      const state = await options.getState();
      assert.equal(state.desktop, null);
      assert.equal(state.workspace?.ready, true);
      await options.event('reply', 'Sandbox answer', { turn: 0, state: 'complete' });
      return 'Sandbox answer';
    },
  });
  assert.deepEqual(result, { text: 'Sandbox answer' });
  assert.equal(executions, 1);
  assert.deepEqual(
    f.calls.map(({ operation }) => operation),
    ['claim', 'agent-workspace', 'context', 'context', 'context', 'event', 'finish'],
  );
  const executionId = f.calls[0].input.executionId;
  assert.equal(typeof executionId, 'string');
  for (const { input } of f.calls) {
    assert.equal(input.executionId, executionId);
    assert.equal(input.attemptId, f.options.attemptId);
  }
  assert.equal(f.calls[1].input.callId, `agent-${String(executionId)}`);
  assert.equal(f.calls.at(-1)?.input.text, 'Sandbox answer');
});

test('rejected sandbox startup never falls back to the host agent or repeats allocation', async () => {
  const rejected = new Error('Older coordinator rejected agent-workspace');
  const f = fixture({
    before: async (operation) => {
      if (operation === 'agent-workspace') throw rejected;
    },
  });
  let executions = 0;
  await assert.rejects(
    executeBotTask({
      ...f.options,
      agentExecutor: async () => {
        executions++;
        return 'unexpected';
      },
    }),
    (error) => error === rejected,
  );
  assert.equal(executions, 0);
  assert.deepEqual(
    f.calls.map(({ operation }) => operation),
    ['claim', 'agent-workspace', 'finish'],
  );
  assert.equal(f.calls.at(-1)?.input.error, true);
});

for (const [label, workspace] of [
  ['missing workspace', null],
  ['stopped workspace', { ready: true, stopped: true, sandboxId: 'sbx-stopped' }],
  ['unconfirmed sandbox allocation', { ready: true, stopped: false }],
  ['readiness deadline', { ready: false, stopped: false, sandboxId: 'sbx-waiting' }],
] satisfies [string, AgentState['workspace']][]) {
  test(`sandbox startup fails closed for ${label}`, async () => {
    const f = fixture({ context: () => ({ ...ready, workspace }) });
    let executions = 0;
    await assert.rejects(
      executeBotTask({
        ...f.options,
        readyTimeoutMs: 0,
        agentExecutor: async () => {
          executions++;
          return 'unexpected';
        },
      }),
      /did not become ready/,
    );
    assert.equal(executions, 0);
    assert.deepEqual(
      f.calls.map(({ operation }) => operation),
      ['claim', 'agent-workspace', 'context', 'finish'],
    );
  });
}

test('settled durable turns skip sandbox allocation and guest execution', async () => {
  for (const settled of [
    { done: false },
    { done: true, text: 'Already complete' },
    { done: true, blocked: true },
  ]) {
    const f = fixture({ settled });
    assert.deepEqual(
      await executeBotTask({
        ...f.options,
        durable: true,
        stepTurn: 0,
        agentExecutor: async () => {
          throw new Error('Settled turn cannot execute');
        },
      }),
      settled,
    );
    assert.deepEqual(
      f.calls.map(({ operation }) => operation),
      ['claim'],
    );
  }
});

test('guest executor failures retain typed model and operation failure details at completion', async () => {
  const cases = [
    {
      error: new ModelRequestError('http', { httpStatus: 429 }),
      field: 'modelFailure',
      value: { kind: 'http', httpStatus: 429 },
    },
    {
      error: new OperationFailure('tool:0:0', 'receipt', new WorkerRelayError('http', 503)),
      field: 'operationFailure',
      value: { key: 'tool:0:0', stage: 'receipt', kind: 'http', httpStatus: 503 },
    },
  ];
  for (const { error, field, value } of cases) {
    const f = fixture();
    await assert.rejects(
      executeBotTask({
        ...f.options,
        agentExecutor: async () => {
          throw error;
        },
      }),
      (caught) => caught === error,
    );
    const finish = f.calls.at(-1);
    assert.equal(finish?.operation, 'finish');
    assert.equal(finish.input.error, true);
    assert.deepEqual(finish.input[field], value);
    assert.equal(f.calls.filter(({ operation }) => operation === 'agent-workspace').length, 1);
  }
});

test('ready compute does not start an agent after task pause or manual takeover', async () => {
  for (const state of [
    { ...ready, stopped: true },
    { ...ready, mode: 'human' },
  ]) {
    const f = fixture({ context: () => state });
    let executions = 0;
    await assert.rejects(
      executeBotTask({
        ...f.options,
        agentExecutor: async () => {
          executions++;
          return 'unexpected';
        },
      }),
      /authorization changed/,
    );
    assert.equal(executions, 0);
    assert.equal(f.calls.filter(({ operation }) => operation === 'agent-workspace').length, 1);
  }
});

test('versioned claim bootstrap skips workspace and readiness reads but later authorization stays fresh', async () => {
  const f = fixture({
    bootstrap: { version: 1, state: ready },
    context: () => ({ ...ready, stopped: true }),
  });
  await executeBotTask({
    ...f.options,
    agentExecutor: async (options, sandboxId) => {
      assert.equal(sandboxId, 'sbx-agentworker');
      assert.equal((await options.getState()).stopped, true);
      return 'Stopped before work';
    },
  });
  assert.equal(f.calls[0].input.agentBootstrapVersion, 1);
  assert.deepEqual(
    f.calls.map((call) => call.operation),
    ['claim', 'context', 'finish'],
  );
});

test('a pending bootstrap state is consumed once before polling fresh readiness', async () => {
  const f = fixture({
    bootstrap: { version: 1, state: { ...ready, workspace: { ready: false, stopped: false } } },
  });
  await executeBotTask({ ...f.options, agentExecutor: async () => 'Ready' });
  assert.deepEqual(
    f.calls.map((call) => call.operation),
    ['claim', 'context', 'finish'],
  );
});

test('malformed advertised bootstrap fails closed without allocation fallback', async () => {
  for (const bootstrap of [
    null,
    { version: 2, state: ready },
    { version: 1 },
    { version: 1, state: { ...ready, workspace: { ready: 'yes', stopped: false } } },
  ]) {
    const f = fixture({ bootstrap });
    let runs = 0;
    await assert.rejects(
      executeBotTask({
        ...f.options,
        agentExecutor: async () => {
          runs++;
          return 'unexpected';
        },
      }),
    );
    assert.equal(runs, 0);
    assert.deepEqual(
      f.calls.map((call) => call.operation),
      ['claim', 'finish'],
    );
  }
});

test('lost claim or partial bootstrap response is not retried and settles only its exact identity', async () => {
  const f = fixture({
    before: async (operation) => {
      if (operation === 'claim') throw new Error('Claim response lost after mutation');
    },
  });
  await assert.rejects(
    executeBotTask({ ...f.options, agentExecutor: async () => assert.fail('No guest may start') }),
    /Claim response lost/,
  );
  assert.deepEqual(
    f.calls.map((call) => call.operation),
    ['claim', 'finish'],
  );
  assert.equal(f.calls[1].input.executionId, f.calls[0].input.executionId);
  assert.equal(f.calls[1].input.attemptId, f.calls[0].input.attemptId);
  assert.equal(f.calls[1].input.error, true);
});

test('host executor claims never request sandbox bootstrap', async () => {
  const f = fixture({ settled: { done: true, text: 'Already finished' } });
  await executeBotTask(f.options);
  assert.equal('agentBootstrapVersion' in f.calls[0].input, false);
  assert.deepEqual(
    f.calls.map((call) => call.operation),
    ['claim'],
  );
});
