import {
  agentBootstrapRequested,
  type AgentBootstrap,
} from '../../shared/contracts/agent-bootstrap.ts';
import type { AgentState } from '../../shared/contracts/model.ts';
import { stringValue, workerInput } from '../input.ts';
import type { TaskRuntime } from './tasks.ts';

type Claim = Awaited<ReturnType<TaskRuntime['claimRun']>>;
type Dependencies = {
  claimRun: (taskId: string, input: unknown) => Promise<Claim>;
  requestWorkspace: (
    taskId: string,
    input: unknown,
    computer: boolean,
    agent: boolean,
  ) => Promise<unknown>;
  taskContext: (taskId: string, input: unknown) => Promise<AgentState>;
};

/** Compose public guarded stages; never hold a transaction across sandbox start. */
export async function claimAgentBootstrap(
  dependencies: Dependencies,
  taskId: string,
  value: unknown,
): Promise<Claim & { agentBootstrap?: AgentBootstrap }> {
  const input = workerInput(value);
  const bootstrap = agentBootstrapRequested(input.agentBootstrapVersion);
  const claim = await dependencies.claimRun(taskId, input);
  if (!bootstrap || claim.settled) return claim;
  await dependencies.requestWorkspace(
    taskId,
    {
      ...input,
      callId: `agent-${stringValue(input.executionId, 'Execution ID')}`,
      reason: 'Run this bot’s agent in its sandbox',
    },
    false,
    true,
  );
  const state = await dependencies.taskContext(taskId, input);
  return { ...claim, agentBootstrap: { version: 1, state } };
}
