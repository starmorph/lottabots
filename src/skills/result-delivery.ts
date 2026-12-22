import type { WorkerCall } from '../recovery/protocol.ts';
import type { ResultReservation, ResultReference } from '../../shared/contracts/result-outbox.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
export { parseResultReservation as resultReservation } from '../../shared/contracts/result-outbox.ts';
import { WorkerRelayError } from '../worker-relay.ts';
import { SkillExecutionError } from './runner.ts';

export class SkillResultAcknowledgementError extends SkillExecutionError {
  readonly callId: string;
  constructor(callId: string, result: Record<string, unknown>, error: unknown) {
    super('result acknowledgement', {
      ...(typeof result.exitCode === 'number' && Number.isInteger(result.exitCode)
        ? { exitCode: result.exitCode }
        : {}),
      ...(error instanceof WorkerRelayError ? { httpStatus: error.httpStatus } : {}),
    });
    this.name = 'SkillResultAcknowledgementError';
    this.callId = callId;
    const detail =
      error instanceof WorkerRelayError
        ? error.kind === 'http'
          ? ` (HTTP ${error.httpStatus})`
          : ` (${error.kind.replaceAll('_', ' ')})`
        : '';
    this.message = `The command returned a result, but saving it could not be confirmed${detail}. The sandbox was kept and the command was not run again.`;
  }
}

/** Only resend a DB receipt to a server advertising atomic, digest-bound storage.
 * The executor, workspace dispatch, and all other mutations remain single-shot. */
export async function acknowledgeSkillResult(
  call: WorkerCall,
  callId: string,
  result: Record<string, unknown>,
  acknowledgementVersion: number | undefined,
  wait: (ms: number) => Promise<unknown>,
) {
  // Guest output cannot replace callback identity or request an uncertain stop.
  const payload = { callId, ...skillResultPayload(result) };
  for (let attempt = 0; ; attempt++) {
    try {
      // A rollback may change the receiver after reservation. Legacy servers
      // must reject this versioned route before touching the result.
      return await call(acknowledgementVersion === 1 ? 'skill-result-v1' : 'skill-finish', payload);
    } catch (error) {
      const transient =
        error instanceof WorkerRelayError &&
        (error.kind !== 'http' || [408, 429, 502, 503, 504].includes(error.httpStatus ?? 0));
      if (acknowledgementVersion !== 1 || !transient || attempt >= 2)
        throw new SkillResultAcknowledgementError(callId, result, error);
      await wait(250 * 2 ** attempt);
    }
  }
}

export type ResultWriter = {
  preflight: (reservation: ResultReservation) => Promise<void>;
  /** Save retries must resend these same result bytes; execution is never retried. */
  save: (reservation: ResultReservation, result: unknown) => Promise<ResultReference>;
};
export type ResultFailureState = 'not_executed' | 'save_unconfirmed' | 'saved';
export class DurableSkillResultError extends SkillResultAcknowledgementError {
  readonly state: ResultFailureState;
  declare readonly resultId?: string;
  declare readonly digest?: string;
  constructor(
    callId: string,
    state: ResultFailureState,
    reference?: { id: string; digest?: string },
    error?: unknown,
  ) {
    super(callId, {}, error);
    this.name = 'DurableSkillResultError';
    this.state = state;
    if (reference) this.resultId = reference.id;
    if (reference?.digest) this.digest = reference.digest;
    this.message =
      state === 'not_executed'
        ? 'The command was not run because result storage or execution authorization could not be confirmed.'
        : state === 'save_unconfirmed'
          ? 'The command returned a result, but durable storage could not be confirmed. The command was not run again.'
          : 'The command result was saved durably, but applying it could not be confirmed. The command was not run again.';
  }
}

export function skillResultPayload(
  result: Record<string, unknown>,
  capabilities?: Pick<ResultReservation, 'outputCaptureVersion'>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of ['stdout', 'stderr', 'exitCode', 'error', 'files', 'skills', 'outputs'])
    if (result[key] !== undefined) payload[key] = result[key];
  // Full captured streams are always retained. Optional metadata is understood
  // only by the coordinator that explicitly advertised its decoder version.
  if (capabilities?.outputCaptureVersion === 1 && result.outputCapture !== undefined)
    payload.outputCapture = result.outputCapture;
  return payload;
}

export async function acknowledgeStoredSkillResult(
  call: WorkerCall,
  callId: string,
  reference: ResultReference,
  wait: (ms: number) => Promise<unknown>,
) {
  const payload = { callId, resultId: reference.id, digest: reference.digest };
  for (let attempt = 0; ; attempt++) {
    try {
      const reply = await call('skill-result-v2', payload);
      if (
        reply.stored !== true ||
        reply.resultId !== reference.id ||
        reply.digest !== reference.digest ||
        reply.applied !== true ||
        !isRecord(reply.result)
      )
        throw new Error('Saved result was not applied');
      return reply.result;
    } catch (error) {
      const transient =
        error instanceof WorkerRelayError &&
        (error.kind !== 'http' || [408, 429, 502, 503, 504].includes(error.httpStatus ?? 0));
      if (!transient || attempt >= 2)
        throw new DurableSkillResultError(callId, 'saved', reference, error);
      await wait(250 * 2 ** attempt);
    }
  }
}
