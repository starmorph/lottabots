import { continuationCandidate } from './eligibility.ts';
import { modelIntensity } from '../../shared/contracts/model-options.ts';
import { parseExecutionProfile } from '../../shared/contracts/execution-profile.ts';
import { isModelProvider } from '../../shared/contracts/model-settings.ts';
import type {
  TaskRecord,
  RecoveryState,
  ModelConfiguration,
} from '../../shared/contracts/entities.ts';
import type { Store } from '../store.ts';
import { record, isInteger } from '../../shared/contracts/validation.ts';
import { createHash } from 'node:crypto';
import { pendingOperationKind } from '../../shared/contracts/debug-trace.ts';

export const RECOVERY_PREFIX = '__recovery_v1__:';
export const RECOVERY_PAYLOAD_LIMIT = 16_000_000;
const JOURNAL_LIMIT = 64_000_000;
export const TASK_LIFETIME_MS = 1_200_000;
export function taskDeadlineExpired(task: TaskRecord) {
  const deadline = task.executionDeadlineAt ?? (task.startedAt ?? NaN) + TASK_LIFETIME_MS;
  return !Number.isFinite(deadline) || Date.now() >= deadline;
}
export function recoverySummary(task: TaskRecord) {
  if (!task.recovery) return undefined;
  const { version, status, revision, turn, resumeCount, pending } = task.recovery;
  const decision = continuationCandidate(task);
  return {
    version,
    status,
    revision,
    turn,
    resumeCount,
    pending: !!pending,
    pendingKind: pendingOperationKind(pending),
    resumeCandidate: decision.canResume,
    decision,
  };
}
/** Workflow replay policy; the runtime must still check task, membership and desktop authority. */
export function recoveryTurnDecision(
  task: TaskRecord,
  turn: unknown,
): 'completed' | 'replayed' | 'blocked' | 'claim' {
  if (!isInteger(turn) || turn < 0 || turn >= 40) throw new Error('Workflow turn is stale');
  if (task.status === 'completed') return 'completed';
  if (task.status === 'running') {
    if (task.recovery?.version !== 1) throw new Error('Task recovery is unavailable');
    if (task.recovery.pending) return 'blocked';
  }
  const checkpointTurn = task.recovery?.turn || 0;
  if (['dispatching', 'running'].includes(task.status) && turn < checkpointTurn) return 'replayed';
  if (turn !== checkpointTurn) throw new Error('Workflow turn does not match the checkpoint');
  return 'claim';
}

export function assertNotQuarantined(task: TaskRecord) {
  if (task.restoreQuarantined || task.recovery?.status === 'quarantined')
    throw new Error(
      'Restored task is quarantined. Send a new message after reviewing the restored Bot Hub.',
    );
}
function bounded(value: unknown): unknown {
  const encoded = JSON.stringify(value);
  if (!encoded || Buffer.byteLength(encoded) > RECOVERY_PAYLOAD_LIMIT)
    throw new Error('Recovery payload exceeds its storage limit');
  return JSON.parse(encoded);
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(record(value)[key])]),
    );
  return value;
}
export const recoveryHash = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(bounded(value))))
    .digest('hex');
export function recoveryModelConfiguration(input: unknown): ModelConfiguration {
  const value = record(input);
  if (
    value.protocolVersion !== 1 ||
    typeof value.provider !== 'string' ||
    !isModelProvider(value.provider) ||
    typeof value.model !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value.model)
  )
    throw new Error(
      'Durable execution requires an explicit provider, model and protocolVersion: 1',
    );
  const intensity = modelIntensity(value.intensity, value.provider, value.model);
  return {
    ...(intensity === undefined ? {} : { intensity }),
    provider: value.provider,
    model: value.model,
    protocolVersion: 1,
    ...(value.executionProfile === undefined
      ? {}
      : { executionProfile: parseExecutionProfile(value.executionProfile) }),
  };
}
export function initialRecovery(configuration: unknown): RecoveryState {
  const modelConfiguration = recoveryModelConfiguration(configuration);
  return {
    version: 1,
    status: 'active',
    revision: 0,
    operations: 0,
    bytes: 0,
    resumeCount: 0,
    modelConfiguration,
    modelFingerprint: recoveryHash(modelConfiguration),
  };
}
const operationKey = (key: unknown) => {
  if (
    typeof key !== 'string' ||
    !/^(model|tool|observation|attachment):\d{1,3}(?::\d{1,3})?$/.test(key)
  )
    throw new Error('Invalid recovery operation key');
  return RECOVERY_PREFIX + key;
};

// All methods execute inside Lab.atomic after its worker/tenant/epoch checks.
// Payloads live in private, RLS-scoped receipts, never in browser task JSON.
export class RecoveryService {
  declare store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  async operate(
    task: TaskRecord,
    input: Record<string, unknown>,
    { deliveryVersion }: { deliveryVersion?: 2 } = {},
  ) {
    assertNotQuarantined(task);
    if (task.recovery?.status === 'blocked')
      throw new Error('Task recovery is blocked by an uncertain operation');
    const meta: RecoveryState = task.recovery || {
      version: 1,
      status: 'active',
      revision: 0,
      operations: 0,
      bytes: 0,
      resumeCount: 0,
    };
    if (meta.version !== 1) throw new Error('Unsupported recovery version');
    if (deliveryVersion === 2 && (!task.attemptId || !task.executionId))
      throw new Error('Recovery delivery requires a current worker identity');
    const save = async (patch: Partial<RecoveryState>) =>
      this.store.saveTask({ ...(await this.store.task(task.id)), recovery: { ...meta, ...patch } });
    if (input.phase === 'load') {
      if (!task.recovery) await save({});
      const checkpoint = record(await this.store.receipt(task.id, RECOVERY_PREFIX + 'checkpoint'));
      return { checkpoint: checkpoint?.value || null, revision: meta.revision, deliveryVersion: 2 };
    }
    if (input.phase === 'checkpoint') {
      const value = record(bounded(input.checkpoint));
      if (
        !isInteger(value.turn) ||
        value.turn < 0 ||
        value.turn > 40 ||
        !Array.isArray(value.messages) ||
        value.messages.length > 600 ||
        typeof value.attachmentsLoaded !== 'boolean'
      )
        throw new Error('Invalid recovery checkpoint');
      const hash = deliveryVersion === 2 ? recoveryHash(value) : undefined;
      if (deliveryVersion === 2 && input.revision !== meta.revision) {
        const previous = record(await this.store.receipt(task.id, RECOVERY_PREFIX + 'checkpoint'));
        const delivery = record(previous.delivery);
        if (
          delivery.version === 2 &&
          delivery.revision === input.revision &&
          isInteger(input.revision) &&
          input.revision + 1 === meta.revision &&
          delivery.attemptId === task.attemptId &&
          delivery.executionId === task.executionId &&
          delivery.hash === hash
        )
          return { revision: meta.revision };
        throw new Error('Recovery checkpoint is stale or changed');
      }
      if (meta.pending) throw new Error('An operation outcome is unconfirmed');
      if (input.revision !== meta.revision) throw new Error('Recovery checkpoint is stale');
      if (value.turn < (meta.turn || 0)) throw new Error('Recovery checkpoint cannot rewind');
      await this.store.putRecoveryReceipt(task.id, RECOVERY_PREFIX + 'checkpoint', {
        value,
        ...(deliveryVersion === 2
          ? {
              delivery: {
                version: 2,
                revision: input.revision,
                hash,
                attemptId: task.attemptId,
                executionId: task.executionId,
              },
            }
          : {}),
      });
      await save({ revision: meta.revision + 1, turn: value.turn });
      return { revision: meta.revision + 1 };
    }
    const key = operationKey(input.key),
      stored = await this.store.receipt(task.id, key),
      prior = stored ? record(stored) : null;
    if (
      deliveryVersion === 2 &&
      (typeof input.deliveryId !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.deliveryId))
    )
      throw new Error('Invalid recovery delivery identity');
    if (input.phase === 'begin') {
      const hash = recoveryHash(input.input);
      if (prior) {
        if (prior.hash !== hash) throw new Error('Recovery operation input changed');
        // Only retries of this reservation delivery may return permission to execute.
        // A new invocation in the same worker must not repeat an uncertain effect.
        if (
          deliveryVersion === 2 &&
          prior.deliveryVersion === 2 &&
          prior.status === 'pending' &&
          meta.pending === input.key &&
          prior.attemptId === task.attemptId &&
          prior.executionId === task.executionId &&
          prior.deliveryId === input.deliveryId
        )
          return { completed: false };
        if (prior.status !== 'completed')
          throw new Error('Operation outcome is uncertain; it will not be replayed');
        return { completed: true, result: prior.result };
      }
      if (meta.pending) throw new Error('An earlier operation outcome is unconfirmed');
      if (meta.operations >= 512 || meta.bytes >= JOURNAL_LIMIT)
        throw new Error('Recovery journal limit reached');
      await this.store.putRecoveryReceipt(task.id, key, {
        hash,
        status: 'pending',
        attemptId: task.attemptId,
        executionId: task.executionId,
        ...(deliveryVersion === 2 ? { deliveryVersion: 2, deliveryId: input.deliveryId } : {}),
        startedAt: Date.now(),
      });
      await save({ pending: String(input.key), operations: meta.operations + 1 });
      return { completed: false };
    }
    if (input.phase === 'complete') {
      const result = bounded(input.result),
        resultHash = deliveryVersion === 2 ? recoveryHash(result) : undefined;
      if (deliveryVersion === 2 && prior?.status === 'completed') {
        if (
          prior.attemptId !== task.attemptId ||
          prior.executionId !== task.executionId ||
          prior.deliveryId !== input.deliveryId
        )
          throw new Error('Recovery operation receipt is stale');
        if (prior.deliveryVersion !== 2 || prior.resultHash !== resultHash)
          throw new Error('Recovery operation result changed');
        return { ok: true };
      }
      if (
        !prior ||
        prior.status !== 'pending' ||
        meta.pending !== input.key ||
        prior.attemptId !== task.attemptId ||
        prior.executionId !== task.executionId ||
        (deliveryVersion === 2 && prior.deliveryId !== input.deliveryId)
      )
        throw new Error('Recovery operation receipt is stale');
      const bytes = Buffer.byteLength(JSON.stringify(result));
      if (meta.bytes + bytes > JOURNAL_LIMIT) throw new Error('Recovery journal limit reached');
      await this.store.putRecoveryReceipt(task.id, key, {
        ...prior,
        status: 'completed',
        result,
        ...(deliveryVersion === 2 ? { deliveryVersion: 2, resultHash } : {}),
        completedAt: Date.now(),
      });
      await save({ pending: null, bytes: meta.bytes + bytes });
      return { ok: true };
    }
    throw new Error('Unknown recovery phase');
  }
}
