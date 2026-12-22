import { Render, type SandboxesClient } from '@renderinc/sdk';
import { durableDispatchEnabled } from './durable-flow.ts';
import type { RuntimeDeps } from './runtime-types.ts';
import { isRecord } from '../shared/contracts/validation.ts';

let currentSandboxClient:
  | { token: string | undefined; ownerId: string | undefined; client: SandboxesClient }
  | undefined;

// Sandbox resources can live in a different Render workspace from Workflows.
// Preserve RENDER_API_KEY for sandbox lifecycle and credential brokering.
function workflowClient() {
  const token = process.env.RENDER_WORKFLOW_API_KEY;
  if (token !== undefined && !token.trim())
    throw new Error('RENDER_WORKFLOW_API_KEY must not be empty when configured');
  if (
    process.env.RENDER_WORKFLOW_WORKSPACE_ID &&
    process.env.RENDER_WORKFLOW_WORKSPACE_ID !== process.env.RENDER_WORKSPACE_ID &&
    !token
  )
    throw new Error('Cross-workspace Workflows require RENDER_WORKFLOW_API_KEY');
  return new Render(token === undefined ? undefined : { token }).workflows;
}

export function sandboxClient() {
  // Sandbox traffic must use the real Render API.
  // Local Workflow mode must not redirect sandbox requests to the dev server.
  const token = process.env.RENDER_API_KEY;
  const ownerId = process.env.RENDER_WORKSPACE_ID;
  if (
    !currentSandboxClient ||
    currentSandboxClient.token !== token ||
    currentSandboxClient.ownerId !== ownerId
  )
    currentSandboxClient = {
      token,
      ownerId,
      client: new Render({ token, ownerId, useLocalDev: false }).sandboxes,
    };
  return currentSandboxClient.client;
}
export async function dispatch(name: string, ...args: unknown[]) {
  const prefix = process.env.WORKFLOW_SLUG ? `${process.env.WORKFLOW_SLUG}/` : '';
  if (name === 'run-bot' && durableDispatchEnabled()) {
    const run = await workflowClient().startFlow(`${prefix}run-bot-durable-v1`, args);
    return run.id;
  }
  const run = await workflowClient().startTask(`${prefix}${name}`, args);
  return run.taskRunId;
}

/** Read only the top-level run; a failed Flow step may still be retried by its parent. */
export const workflowStatus: NonNullable<RuntimeDeps['workflowStatus']> = async (id) => {
  // Prefixes come from the pinned SDK's TaskRun and FlowRun API schemas.
  if (!/^(trn|frn)-[a-zA-Z0-9]+$/.test(id)) return { id, status: 'unknown' };
  const client = workflowClient();
  const run: unknown = id.startsWith('frn-')
    ? await client.getFlowRun(id, AbortSignal.timeout(5000))
    : await client.getTaskRun(id);
  if (!isRecord(run) || run.id !== id) return { id, status: 'unknown' };
  const status = run.status === 'completed' ? 'succeeded' : run.status;
  if (
    status !== 'pending' &&
    status !== 'running' &&
    status !== 'paused' &&
    status !== 'succeeded' &&
    status !== 'failed' &&
    status !== 'canceled'
  )
    return { id, status: 'unknown' };
  return { id, status };
};
