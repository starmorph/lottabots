import type { TaskRecord } from '../../shared/contracts/entities.ts';
import { operationFailureDetails } from '../../shared/contracts/operation-failure.ts';
import { record } from '../../shared/contracts/validation.ts';
import type { Store } from '../store.ts';
import { RECOVERY_PREFIX, recoveryHash } from '../recovery/service.ts';

const labels: Readonly<Record<string, string>> = {
  request_secret: 'Opening the secure key-entry form',
  list_secrets: 'Reading saved secret metadata',
  manage_secret: 'Updating a saved secret',
  run_command: 'Running the command',
  run_skill: 'Running the skill',
  install_skill: 'Installing the skill',
  coding_agent: 'Running the coding agent',
  read_command_output: 'Reading saved command output',
  call_connector_tool: 'Calling the connected service',
  list_connector_tools: 'Reading available connection tools',
  start_computer: 'Starting the desktop',
  computer: 'Using the desktop',
  read_file: 'Reading the working file',
  write_file: 'Saving the working file',
  read_webpage: 'Reading the web page',
};
const secretActions: Readonly<Record<string, string>> = {
  disconnect: 'Disconnecting the saved secret',
  connect: 'Connecting the saved secret',
  replace: 'Opening the replacement key-entry form',
  delete: 'Deleting the saved secret',
  cancel: 'Cancelling the key-entry form',
  review: 'Checking the secret connection',
};

/** Identify the action from the saved model call, not worker-supplied labels or raw errors. */
export async function pendingActionFailure(
  store: Pick<Store, 'receipt'>,
  task: TaskRecord,
  metadata?: unknown,
) {
  const pending = task.recovery?.pending;
  if (!pending) return undefined;
  const match = /^tool:(\d{1,3}):(\d{1,3})$/.exec(pending);
  let name: string | undefined;
  let label = 'The last action';
  if (match) {
    const model = record(await store.receipt(task.id, `${RECOVERY_PREFIX}model:${match[1]}`));
    const operation = record(await store.receipt(task.id, RECOVERY_PREFIX + pending));
    const content = record(model.result).content;
    if (model.status === 'completed' && Array.isArray(content)) {
      const call: unknown = content.filter((item: unknown) => record(item).type === 'tool_use')[
        Number(match[2])
      ];
      if (call && recoveryHash(call) === operation.hash) {
        const tool = record(call);
        if (typeof tool.name === 'string') {
          name = tool.name;
          label = Object.hasOwn(labels, name) ? labels[name] : 'Using a tool';
          const action = record(tool.input).action;
          if (name === 'manage_secret' && typeof action === 'string')
            label = Object.hasOwn(secretActions, action) ? secretActions[action] : label;
        }
      }
    }
  }
  const candidate = operationFailureDetails(metadata);
  const failure = candidate?.key === pending ? candidate : undefined;
  const reason =
    failure?.kind === 'http' && failure.httpStatus !== undefined
      ? `the server returned HTTP ${failure.httpStatus}`
      : failure?.kind === 'timeout'
        ? 'the server did not respond in time'
        : failure?.kind === 'network'
          ? 'the connection to the server was lost'
          : failure?.kind === 'invalid_response'
            ? 'the server response could not be read'
            : undefined;
  const next =
    name && ['request_secret', 'list_secrets', 'manage_secret'].includes(name)
      ? 'Open this bot’s Secrets panel to check its current state before trying again.'
      : name === 'computer'
        ? 'Check the desktop before repeating that action.'
        : 'Check the affected service before repeating that action.';
  if (failure?.stage === 'receipt')
    return `${label} returned a result, but saving its confirmation failed${reason ? `: ${reason}` : ''}. The action was not repeated. ${next}`;
  return reason
    ? `${label} stopped: ${reason}. Its effects could not be confirmed, so it was not repeated. ${next}`
    : `${label} stopped before its result could be confirmed. It was not repeated. ${next}`;
}
