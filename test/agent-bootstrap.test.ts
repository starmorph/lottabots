import test from 'node:test';
import assert from 'node:assert/strict';
import { claimAgentBootstrap } from '../src/runtime/agent-bootstrap.ts';
import { parseAgentBootstrap } from '../shared/contracts/agent-bootstrap.ts';
import type { AgentState } from '../shared/contracts/model.ts';
import { record } from '../shared/contracts/validation.ts';

const identity = { attemptId: 'attempt', executionId: 'execution', agentBootstrapVersion: 1 };
const state: AgentState = {
  mode: 'agent',
  stopped: false,
  workspace: { ready: true, stopped: false, sandboxId: 'sbx-ready' },
  desktop: null,
};
function fixture() {
  const stages: string[] = [];
  let cancelled = false;
  const dependencies = {
    claimRun: async (taskId: string, input: unknown) => {
      assert.equal(taskId, 'task');
      assert.equal(record(input).executionId, 'execution');
      stages.push('claim');
      return { ok: true };
    },
    requestWorkspace: async (taskId: string, input: unknown, computer: boolean, agent: boolean) => {
      assert.equal(taskId, 'task');
      assert.equal(computer, false);
      assert.equal(agent, true);
      assert.equal(record(input).callId, 'agent-execution');
      assert.equal(record(input).attemptId, 'attempt');
      if (cancelled) throw Error('Worker no longer owns task');
      stages.push('workspace');
    },
    taskContext: async (taskId: string, input: unknown) => {
      assert.equal(taskId, 'task');
      assert.equal(record(input).executionId, 'execution');
      if (cancelled) throw Error('Worker no longer owns task');
      stages.push('context');
      return state;
    },
  };
  return {
    dependencies,
    stages,
    cancel: () => {
      cancelled = true;
    },
  };
}

test('claim bootstrap composes the existing guarded stages in order without requesting a desktop', async () => {
  const f = fixture();
  const result = await claimAgentBootstrap(f.dependencies, 'task', identity);
  assert.deepEqual(f.stages, ['claim', 'workspace', 'context']);
  assert.equal(result.ok, true);
  assert.deepEqual(parseAgentBootstrap(result), { version: 1, state });
});

test('legacy claims and settled durable turns skip bootstrap stages', async () => {
  const f = fixture();
  assert.deepEqual(
    await claimAgentBootstrap(f.dependencies, 'task', {
      attemptId: 'attempt',
      executionId: 'execution',
    }),
    { ok: true },
  );
  assert.deepEqual(f.stages, ['claim']);
  for (const settled of [
    { done: false },
    { done: true, text: 'Already complete' },
    { done: true, blocked: true },
  ]) {
    const result = await claimAgentBootstrap(
      { ...f.dependencies, claimRun: async () => ({ settled }) },
      'task',
      identity,
    );
    assert.deepEqual(result, { settled });
  }
  assert.deepEqual(f.stages, ['claim']);
});

test('unknown bootstrap request versions fail before claim mutation', async () => {
  for (const version of [null, false, 0, 2, '1', {}]) {
    const f = fixture();
    await assert.rejects(
      claimAgentBootstrap(f.dependencies, 'task', { ...identity, agentBootstrapVersion: version }),
      /Unsupported agent bootstrap/,
    );
    assert.deepEqual(f.stages, []);
  }
});

test('cancellation between bootstrap stages is rechecked without repeating claim or allocation', async () => {
  for (const stage of ['claim', 'workspace']) {
    const f = fixture();
    const dependencies = {
      ...f.dependencies,
      claimRun: async (taskId: string, input: unknown) => {
        const result = await f.dependencies.claimRun(taskId, input);
        if (stage === 'claim') f.cancel();
        return result;
      },
      requestWorkspace: async (
        taskId: string,
        input: unknown,
        computer: boolean,
        agent: boolean,
      ) => {
        await f.dependencies.requestWorkspace(taskId, input, computer, agent);
        if (stage === 'workspace') f.cancel();
      },
    };
    await assert.rejects(claimAgentBootstrap(dependencies, 'task', identity), /no longer owns/);
    assert.deepEqual(f.stages, stage === 'claim' ? ['claim'] : ['claim', 'workspace']);
  }
});

test('uncertain workspace allocation is propagated with no context read or retry', async () => {
  const f = fixture();
  let allocations = 0;
  await assert.rejects(
    claimAgentBootstrap(
      {
        ...f.dependencies,
        requestWorkspace: async () => {
          allocations++;
          throw Error('Workspace dispatch unconfirmed');
        },
      },
      'task',
      identity,
    ),
    /dispatch unconfirmed/,
  );
  assert.equal(allocations, 1);
  assert.deepEqual(f.stages, ['claim']);
});
