import { ResultStorageError, storageErrorCode } from '../results/writer.ts';
import { WorkerRelayError } from '../worker-relay.ts';

/** The step before execution that stopped a command. Nothing ran in any of them. */
export type NotExecutedStep = 'input' | 'executor' | 'reservation' | 'preflight' | 'authorization';

/** The task or sandbox changed while result storage was being prepared. */
export class AuthorizationChanged extends Error {
  readonly reason: 'mode' | 'stopped' | 'workspace_not_ready' | 'workspace_stopped';
  constructor(reason: AuthorizationChanged['reason']) {
    super('Execution authorization changed');
    this.name = 'AuthorizationChanged';
    this.reason = reason;
  }
}

/** A cause safe for operator logs: fixed labels and codes, never values or messages. */
export function notExecutedReason(error: unknown): string {
  if (error instanceof ResultStorageError) return error.reason;
  if (error instanceof AuthorizationChanged) return error.reason;
  if (error instanceof WorkerRelayError)
    return `relay_${error.kind}${error.httpStatus ? `:${error.httpStatus}` : ''}`;
  return storageErrorCode(error);
}

/** One line an operator can join with the task's tool call: which step stopped it and why. */
export function logNotExecuted(
  executionId: string,
  callId: string,
  step: NotExecutedStep,
  error: unknown,
): void {
  console.warn(
    JSON.stringify({
      event: 'skill-not-executed',
      executionId,
      callId,
      step,
      reason: notExecutedReason(error),
    }),
  );
}
