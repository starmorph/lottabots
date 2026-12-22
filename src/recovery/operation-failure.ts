import type { OperationFailureDetails } from '../../shared/contracts/operation-failure.ts';
import { WorkerRelayError } from '../worker-relay.ts';

export class OperationFailure extends Error {
  readonly code = 'recovery_uncertain';
  readonly details: OperationFailureDetails;
  constructor(key: string, stage: OperationFailureDetails['stage'], error: unknown) {
    super(
      stage === 'receipt'
        ? 'The action returned a result, but its saved receipt could not be confirmed.'
        : 'The action result could not be confirmed.',
    );
    this.name = 'OperationFailure';
    this.details = {
      key,
      stage,
      kind: error instanceof WorkerRelayError ? error.kind : 'internal',
      ...(error instanceof WorkerRelayError && error.httpStatus !== undefined
        ? { httpStatus: error.httpStatus }
        : {}),
    };
  }
}
