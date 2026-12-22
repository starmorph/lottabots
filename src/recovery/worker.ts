import type { WorkerCall, RecoveryResponse } from './protocol.ts';
import type { Recovery, Checkpoint } from '../../shared/contracts/model.ts';
import { SkillResultAcknowledgementError } from '../skills/result-delivery.ts';
import { ModelRequestError } from '../providers/model-failure.ts';
import { deliverReceipt } from './delivery.ts';
import { OperationFailure } from './operation-failure.ts';
import { record } from '../../shared/contracts/validation.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ResultReservation, ResultReference } from '../../shared/contracts/result-outbox.ts';
import {
  encodeRecoveryPayload,
  recoveryPayloadPhase,
} from '../../shared/contracts/recovery-payload.ts';

export type JournalWriter = (
  reservation: ResultReservation,
  payload: unknown,
) => Promise<ResultReference>;
type WorkerRecovery = Recovery & { skillStartVersion?: number };

// Only receipt delivery is retried here. The operation itself is always single-shot.
const identifier = (value: unknown) =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,150}$/.test(value) ? value : undefined;

/** The call ID joins this line with the web service's connector-call log. Only
 * identifiers are logged, never the call's arguments or results. */
function logUnconfirmed(failure: OperationFailure, input: unknown): void {
  try {
    const call = record(input);
    const callId = identifier(call.id),
      toolName = identifier(call.name);
    console.warn(
      JSON.stringify({
        event: 'operation-unconfirmed',
        ...failure.details,
        ...(callId ? { callId } : {}),
        ...(toolName ? { toolName } : {}),
      }),
    );
  } catch {
    // Diagnostics never replace the original failure.
  }
}

export function workerRecovery(
  call: WorkerCall,
  {
    wait = sleep,
    journalWriter,
  }: { wait?: (ms: number) => Promise<unknown>; journalWriter?: JournalWriter } = {},
): WorkerRecovery {
  let revision = 0;
  let journalStorageVersion: number | undefined;
  let journalWorkspaceId: string | undefined;
  const deliver = async (input: Record<string, unknown>): Promise<RecoveryResponse> => {
    if (journalStorageVersion !== undefined) {
      if (journalStorageVersion !== 1 || !journalWriter)
        throw new Error('Durable recovery storage is unavailable');
      // Snapshot before the first await. The reservation and every private write
      // describe identical bytes even if the original transcript changes later.
      const encoded = encodeRecoveryPayload(input);
      const payload: unknown = JSON.parse(encoded);
      const digest = createHash('sha256').update(encoded).digest('hex');
      const reservation: ResultReservation = {
        version: 1,
        id: randomUUID(),
        token: randomBytes(32).toString('hex'),
        ...(journalWorkspaceId === undefined ? {} : { workspaceId: journalWorkspaceId }),
      };
      const reserve = {
        phase: 'reserve',
        reservation,
        digest,
        bytes: Buffer.byteLength(encoded),
        payloadPhase: recoveryPayloadPhase(input.phase),
      };
      const reserved = await deliverReceipt(() => call('recovery-v3', reserve), wait);
      if (reserved.reserved !== true)
        throw new Error('Recovery storage reservation was not confirmed');
      const stored = await journalWriter(reservation, payload);
      if (stored.id !== reservation.id || stored.digest !== digest)
        throw new Error('Recovery storage receipt did not match the reserved payload');
      const apply = { phase: 'apply', payloadId: reservation.id, digest };
      return deliverReceipt(() => call('recovery-v3', apply), wait);
    }
    return recovery.deliveryVersion === 2
      ? deliverReceipt(() => call('recovery-v2', input), wait)
      : call('recovery', input);
  };
  const recovery: WorkerRecovery = {
    async load() {
      const saved = await deliverReceipt(() => call('recovery', { phase: 'load' }), wait);
      if (saved.revision === undefined) throw new Error('Missing recovery revision');
      revision = saved.revision;
      recovery.deliveryVersion = saved.deliveryVersion;
      journalStorageVersion = saved.journalStorageVersion;
      journalWorkspaceId = saved.journalWorkspaceId;
      recovery.skillStartVersion = saved.skillStartVersion;
      return saved.checkpoint ?? null;
    },
    async checkpoint(checkpoint: Checkpoint) {
      const saved = await deliver({ phase: 'checkpoint', revision, checkpoint });
      if (saved.revision === undefined) throw new Error('Missing recovery revision');
      revision = saved.revision;
    },
    async run<T>(key: string, input: unknown, fn: () => Promise<T>): Promise<T> {
      // A new invocation may not reuse an uncertain reservation, even in this worker.
      const deliveryId = randomUUID();
      const reservation = await deliver({ phase: 'begin', key, input, deliveryId });
      if (reservation.completed) return reservation.result as T;
      let stage: 'execution' | 'receipt' = 'execution';
      try {
        const result = await fn();
        stage = 'receipt';
        await deliver({ phase: 'complete', key, result, deliveryId });
        return result;
      } catch (error) {
        if (error instanceof SkillResultAcknowledgementError || error instanceof ModelRequestError)
          throw error;
        const failure = new OperationFailure(key, stage, error);
        logUnconfirmed(failure, input);
        throw failure;
      }
    },
  };
  return recovery;
}
