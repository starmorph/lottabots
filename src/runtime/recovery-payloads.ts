import { authorizeMultiplayerExecution } from './multiplayer-isolation.ts';
import type { Lab } from '../lab.ts';
import { workerInput } from '../input.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import { parseResultReservation } from '../../shared/contracts/result-outbox.ts';
import {
  reserveRecoveryPayload,
  loadRecoveryPayload,
  markRecoveryPayloadApplied,
  pendingRecoveryPayloads,
} from '../results/journal-storage.ts';
import { assertNotQuarantined } from '../recovery/service.ts';

type Context = Pick<
  Lab,
  'config' | 'authorizeRun' | 'authorizeTask' | 'session' | 'store' | 'taskRecovery'
>;
const allowed = (input: Record<string, unknown>, fields: string[]) => {
  if (
    Object.keys(input).some(
      (key) => ![...fields, 'attemptId', 'executionId', 'epoch'].includes(key),
    )
  )
    throw new Error('Recovery transport accepts references only');
};

/** Serialized by Lab.atomic; the full journal payload never crosses the public callback. */
export async function taskRecoveryPayload(this: Context, taskId: string, value: unknown) {
  if (!this.config.durableResultStorage) throw new Error('Durable recovery storage is unavailable');
  const input = workerInput(value);
  const task = await this.authorizeRun(taskId, input);
  assertNotQuarantined(task);
  if (!task.attemptId || !task.executionId || !task.recovery?.modelFingerprint)
    throw new Error('Recovery requires a claimed worker and model identity');
  if (task.sessionId)
    await this.authorizeTask(this.session(task.sessionId), taskId, task.desktopEpoch);
  if (typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest))
    throw new Error('Invalid recovery payload digest');
  if (input.phase === 'reserve') {
    allowed(input, ['phase', 'reservation', 'digest', 'bytes', 'payloadPhase']);
    if (
      !['begin', 'complete', 'checkpoint'].includes(String(input.payloadPhase)) ||
      typeof input.bytes !== 'number' ||
      !Number.isSafeInteger(input.bytes) ||
      input.bytes < 1 ||
      input.bytes > 16_000_000
    )
      throw new Error('Invalid recovery payload reservation');
    const reservation = parseResultReservation(input.reservation);
    if (reservation.workspaceId !== task.authorization?.workspaceId)
      throw new Error('Recovery workspace mismatch');
    const phase = input.payloadPhase;
    if (phase !== 'begin' && phase !== 'complete' && phase !== 'checkpoint')
      throw new Error('Invalid recovery payload phase');
    await reserveRecoveryPayload(
      this.store,
      {
        taskId,
        attemptId: task.attemptId,
        executionId: task.executionId,
        ...(task.authorization ? { authorization: task.authorization } : {}),
      },
      reservation,
      { digest: input.digest, bytes: input.bytes, payloadPhase: phase },
    );
    return { reserved: true as const };
  }
  if (input.phase !== 'apply') throw new Error('Unknown recovery transport phase');
  allowed(input, ['phase', 'payloadId', 'digest']);
  if (typeof input.payloadId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.payloadId))
    throw new Error('Invalid recovery payload ID');
  const row = await loadRecoveryPayload(this.store, input.payloadId);
  if (
    !row ||
    row.digest !== input.digest ||
    row.identity.taskId !== task.id ||
    row.identity.attemptId !== task.attemptId ||
    row.identity.executionId !== task.executionId ||
    (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
      (key) => row.identity.authorization?.[key] !== task.authorization?.[key],
    )
  )
    throw new Error('Recovery payload belongs to another execution');
  if (
    !isRecord(row.payload) ||
    !['begin', 'complete', 'checkpoint'].includes(String(row.payload.phase)) ||
    ['attemptId', 'executionId', 'epoch', 'authorization', 'scope'].some(
      (key) => key in row.payload,
    )
  )
    throw new Error('Invalid stored recovery payload');
  const response = await this.taskRecovery(
    taskId,
    {
      ...row.payload,
      attemptId: task.attemptId,
      executionId: task.executionId,
    },
    { deliveryVersion: 2 },
  );
  await markRecoveryPayloadApplied(this.store, row.id);
  return response;
}

type ReconcileContext = Pick<Lab, 'config' | 'store' | 'recovery' | 'atomic' | 'deps' | 'closing'>;
const scans = new WeakMap<Lab['store'], string>();
/** Recover receipt persistence only. Beginning an operation or executing work is never replayed. */
export async function reconcileRecoveryPayloads(this: ReconcileContext) {
  if (!this.config.durableResultStorage || this.closing) return;
  await this.deps.assertMembership?.();
  let rows = await pendingRecoveryPayloads(this.store, 25, scans.get(this.store));
  if (!rows.length && scans.has(this.store)) {
    scans.delete(this.store);
    rows = await pendingRecoveryPayloads(this.store, 25);
  }
  for (const reference of rows) {
    if (this.closing) return;
    scans.set(this.store, reference.id);
    try {
      await this.atomic(async () => {
        await this.deps.assertMembership?.();
        const row = await loadRecoveryPayload(this.store, reference.id);
        if (!row || row.appliedAt !== null) return;
        const task = await this.store.task(row.identity.taskId);
        assertNotQuarantined(task);
        await authorizeMultiplayerExecution(this.deps, await this.store.bot(task.botId), task);
        if (
          task.deletedAt ||
          !task.recovery?.modelFingerprint ||
          row.identity.attemptId !== task.attemptId ||
          row.identity.executionId !== task.executionId ||
          (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
            (key) =>
              row.identity.authorization?.[key] !== task.authorization?.[key] ||
              task.authorization?.[key] !== this.config.tenantScope?.[key],
          ) ||
          !['complete', 'checkpoint'].includes(String(row.payload.phase)) ||
          ['attemptId', 'executionId', 'epoch', 'authorization', 'scope'].some(
            (key) => key in row.payload,
          )
        )
          return;
        // Cold recovery blocks uncertain intents. A matching completion receipt
        // proves this one outcome; operate still validates its key, hash and delivery ID.
        const candidate =
          task.recovery.status === 'blocked' &&
          row.payload.phase === 'complete' &&
          task.recovery.pending === row.payload.key
            ? { ...task, recovery: { ...task.recovery, status: 'active' as const } }
            : task;
        await this.recovery.operate(candidate, row.payload, { deliveryVersion: 2 });
        await markRecoveryPayloadApplied(this.store, row.id);
        await this.deps.assertMembership?.();
      });
    } catch {
      // A stale or malformed row cannot block other tasks; membership loss stops the scan.
      await this.deps.assertMembership?.();
    }
  }
}
