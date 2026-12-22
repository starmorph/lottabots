import type { Lab } from '../lab.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import type { SkillOperationRecord } from '../../shared/contracts/skill-operation.ts';
import type { Store } from '../store.ts';
import { text } from '../store.ts';
import { codingInput } from '../../shared/contracts/coding.ts';
import { commandResultPreview } from '../../shared/contracts/command-output.ts';
import { normalizeInstall } from '../skills/catalog.ts';
import { isRecord, record } from '../../shared/contracts/validation.ts';
import { stringValue, workerInput } from '../input.ts';
import {
  assertNotQuarantined,
  RECOVERY_PREFIX,
  RECOVERY_PAYLOAD_LIMIT,
  recoveryHash,
} from '../recovery/service.ts';
import {
  loadResult,
  markResultDelivered,
  pendingResults,
  type StoredResult,
} from '../results/storage.ts';
import { workspacePrefix } from '../tenancy/capability.ts';

type Context = Pick<
  Lab,
  | 'store'
  | 'config'
  | 'deps'
  | 'sessions'
  | 'atomic'
  | 'skillFinish'
  | 'closing'
  | 'resultScanAfter'
>;
type AccessContext = Pick<Lab, 'store' | 'config' | 'deps'>;
const deliveredScanAfter = new WeakMap<Store, string>();

function matchesArguments(call: Record<string, unknown>, operation: SkillOperationRecord) {
  const input = record(call.input);
  try {
    const args =
      operation.name === 'install_skill'
        ? normalizeInstall(input)
        : operation.name === 'coding_agent'
          ? codingInput(input)
          : operation.name === 'run_command'
            ? { command: text(input.command, 'Command', 8000) }
            : operation.name === 'run_skill'
              ? { skill: input.skill, command: text(input.command, 'Skill command', 8000) }
              : undefined;
    return args !== undefined && recoveryHash(args) === recoveryHash(operation.args);
  } catch {
    return false;
  }
}

/** Only the original persisted model call can bind a command result to a tool journal entry. */
async function matchingJournalEntry(
  this: AccessContext,
  task: TaskRecord,
  row: StoredResult,
  operation: SkillOperationRecord,
) {
  const meta = task.recovery;
  const match = /^tool:(\d{1,3}):(\d{1,3})$/.exec(meta?.pending ?? '');
  if (
    !meta ||
    meta.version !== 1 ||
    !['active', 'blocked'].includes(meta.status) ||
    !match ||
    task.attemptId !== row.identity.attemptId ||
    task.executionId !== row.identity.executionId ||
    task.sessionId !== row.identity.sessionId ||
    task.desktopEpoch !== row.identity.desktopEpoch
  )
    return;
  const key = meta.pending!;
  const receipt = record(await this.store.receipt(task.id, RECOVERY_PREFIX + key));
  const model = record(await this.store.receipt(task.id, RECOVERY_PREFIX + `model:${match[1]}`));
  const content = record(model.result).content;
  if (
    receipt.status !== 'pending' ||
    receipt.attemptId !== row.identity.attemptId ||
    receipt.executionId !== row.identity.executionId ||
    model.status !== 'completed' ||
    !Array.isArray(content)
  )
    return;
  const calls: unknown[] = content.filter(
    (part: unknown) => isRecord(part) && part.type === 'tool_use',
  );
  const call = record(calls[Number(match[2])]);
  if (
    call.id !== row.identity.callId ||
    call.name !== operation.name ||
    !matchesArguments(call, operation) ||
    recoveryHash(call) !== receipt.hash
  )
    return;
  return { meta, key, receipt };
}

async function completeResultJournal(
  this: AccessContext,
  task: TaskRecord,
  row: StoredResult,
  operation: SkillOperationRecord,
  result: unknown,
  applied: boolean,
) {
  const match = await matchingJournalEntry.call(this, task, row, operation);
  if (!match) return;
  const { meta, key, receipt } = match;
  const journalResult = applied
    ? result
    : {
        ...commandResultPreview(row.result, {
          taskId: task.id,
          resultId: row.id,
          digest: row.digest,
        }),
        error:
          'The command result was recovered after execution ended. Sandbox files were not applied and the command was not run again.',
        resultId: row.id,
        digest: row.digest,
        resultUrl: resultLink.call(this, task.id, row.id),
      };
  const encoded = JSON.stringify(journalResult);
  if (
    !encoded ||
    Buffer.byteLength(encoded) > RECOVERY_PAYLOAD_LIMIT ||
    meta.bytes + Buffer.byteLength(encoded) > 64_000_000
  )
    return;
  await this.store.putRecoveryReceipt(task.id, RECOVERY_PREFIX + key, {
    ...receipt,
    status: 'completed',
    result: journalResult,
    ...(receipt.deliveryVersion === 2 ? { resultHash: recoveryHash(journalResult) } : {}),
    completedAt: Date.now(),
  });
  const terminal = task.status === 'failed' || task.status === 'interrupted';
  const confirmation =
    'The saved command result is now confirmed. ' +
    (applied ? '' : 'Sandbox files were not applied. ') +
    `The command was not run again and no further work was started. [View saved result](${resultLink.call(this, task.id, row.id)})`;
  // Clearing this one proven intent never queues the task or bypasses sandbox resume checks.
  await this.store.saveTask({
    ...task,
    ...(terminal ? { result: confirmation } : {}),
    recovery: {
      ...meta,
      pending: null,
      status: 'active',
      bytes: meta.bytes + Buffer.byteLength(encoded),
    },
  });
  // An already-delivered result has no pending publication to correct its old uncertainty notice.
  // Persist this correction with the receipt so retries cannot duplicate it.
  if (terminal && row.deliveredAt !== null)
    await this.store.chat(task.botId, 'system', confirmation, { taskId: task.id });
}
const resultFields = new Set([
  'error',
  'stdout',
  'stderr',
  'exitCode',
  'outputs',
  'files',
  'skills',
  'outputCapture',
]);
const identifier = (value: unknown) => {
  if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value))
    throw new Error('Invalid saved result ID');
  return value;
};
const sameAuthorization = (left: TaskRecord['authorization'], right: TaskRecord['authorization']) =>
  (['userId', 'workspaceId', 'authorizationVersion'] as const).every(
    (key) => left?.[key] === right?.[key],
  );

export async function saved(
  this: AccessContext,
  taskId: string,
  resultId: string,
  includeFiles = true,
) {
  await this.deps.assertMembership?.();
  const task = await this.store.task(taskId);
  assertNotQuarantined(task);
  await this.store.bot(task.botId);
  if (task.deletedAt || !sameAuthorization(task.authorization, this.config.tenantScope))
    throw new Error('Bot Hub authorization changed');
  const row = await loadResult(this.store, identifier(resultId), { includeFiles });
  if (
    !row ||
    row.identity.taskId !== taskId ||
    !sameAuthorization(row.identity.authorization, task.authorization)
  )
    throw new Error('Saved result is unavailable');
  const operation = await this.store.skillOperation(taskId, row.identity.callId);
  if (
    !operation ||
    operation.resultId !== row.id ||
    operation.taskId !== taskId ||
    operation.attemptId !== row.identity.attemptId ||
    operation.executionId !== row.identity.executionId ||
    operation.sessionId !== row.identity.sessionId
  )
    throw new Error('Saved result does not match its operation');
  await this.deps.assertMembership?.();
  return { row, task, operation };
}

export function resultLink(this: Pick<Lab, 'config'>, taskId: string, resultId: string) {
  return `${this.config.tenantScope ? workspacePrefix(this.config.tenantScope) : ''}/api/tasks/${taskId}/results/${resultId}`;
}

/** Caller must authenticate the operator; this method rechecks scope and deletion. */
export async function savedSkillResult(this: Context, taskId: string, resultId: string) {
  return this.atomic(async () => {
    const { row } = await saved.call(this, taskId, resultId);
    return { resultId: row.id, digest: row.digest, result: row.result };
  });
}

async function settle(
  this: Context,
  taskId: string,
  resultId: string,
  digest: string,
  publish: boolean,
) {
  const initial = await this.atomic(() => saved.call(this, taskId, resultId));
  if (initial.row.digest !== digest) throw new Error('Saved result digest changed');
  const { row } = initial;
  const session = this.sessions.get(row.identity.sessionId);
  let result: unknown;
  let applied = false;
  if (
    initial.task.attemptId === row.identity.attemptId &&
    initial.task.executionId === row.identity.executionId &&
    (initial.operation.status === 'completed' ||
      initial.operation.status === 'failed' ||
      (initial.task.status === 'running' &&
        session &&
        !session.stopped &&
        session.mode === 'agent' &&
        session.activeTaskId === taskId &&
        session.epoch === row.identity.desktopEpoch &&
        initial.task.desktopEpoch === row.identity.desktopEpoch &&
        session.skillBusy?.taskId === taskId &&
        session.skillBusy.callId === row.identity.callId))
  ) {
    try {
      result = await this.skillFinish(taskId, {
        ...Object.fromEntries(
          Object.entries(record(row.result)).filter(([key]) => resultFields.has(key)),
        ),
        callId: row.identity.callId,
        attemptId: row.identity.attemptId,
        executionId: row.identity.executionId,
      });
      applied = !(isRecord(result) && result.ignored === true);
    } catch {
      // Retain malformed or no-longer-authorized results for inspection; never rerun a command.
      // The transaction below rechecks membership before making anything visible.
    }
  }
  if (applied)
    result = {
      ...record(result),
      ...commandResultPreview(row.result, { taskId, resultId, digest: row.digest }),
    };
  await this.atomic(async () => {
    const current = await saved.call(this, taskId, resultId);
    if (current.row.digest !== digest) throw new Error('Saved result digest changed');
    await completeResultJournal.call(
      this,
      current.task,
      current.row,
      current.operation,
      result,
      applied,
    );
    if (current.row.deliveredAt !== null) return;
    if (publish || !applied) {
      const summary = commandResultPreview(current.row.result, {
        taskId,
        resultId,
        digest: current.row.digest,
      });
      await this.store.chat(
        current.task.botId,
        'system',
        `${applied ? 'Recovered the saved command result.' : 'A saved command result is available for inspection. Sandbox files were not applied.'} The command was not run again. [View saved result](${resultLink.call(this, taskId, resultId)})` +
          ` Full captured output is available with read_command_output; the following text is a preview.\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\``,
        { taskId },
      );
    }
    if (!applied && current.operation.status === 'running')
      await this.store.saveSkillOperation({ ...current.operation, status: 'interrupted' });
    await markResultDelivered(this.store, resultId);
    await this.deps.assertMembership?.();
  });
  // Release only this completed command's fence, after all durable visibility writes commit.
  if (
    !applied &&
    session?.skillBusy?.taskId === taskId &&
    session.skillBusy.callId === row.identity.callId
  )
    session.skillBusy = null;
  return { stored: true as const, resultId, digest, applied, ...(applied ? { result } : {}) };
}

export async function skillResult(this: Context, taskId: string, value: unknown) {
  const input = workerInput(value);
  if (this.closing) throw new Error('Runtime is stopping');
  if (
    Object.keys(input).some(
      (key) => !['callId', 'resultId', 'digest', 'attemptId', 'executionId', 'epoch'].includes(key),
    )
  )
    throw new Error('Saved result callback must contain a reference only');
  const resultId = identifier(input.resultId),
    callId = stringValue(input.callId, 'Tool call ID');
  if (typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest))
    throw new Error('Invalid saved result digest');
  await this.atomic(async () => {
    const { row, task } = await saved.call(this, taskId, resultId, false);
    if (
      row.identity.callId !== callId ||
      row.identity.attemptId !== input.attemptId ||
      row.identity.executionId !== input.executionId ||
      task.attemptId !== input.attemptId ||
      task.executionId !== input.executionId
    )
      throw new Error('Saved result worker is stale');
  });
  return settle.call(this, taskId, resultId, input.digest, false);
}

export async function reconcileSkillResults(this: Context) {
  if (!this.config.durableResultStorage || this.closing) return;
  await this.deps.assertMembership?.();
  let references = await pendingResults(this.store, 25, this.resultScanAfter);
  if (!references.length && this.resultScanAfter) {
    this.resultScanAfter = undefined;
    references = await pendingResults(this.store, 25);
  }
  for (const reference of references) {
    if (this.closing) return;
    this.resultScanAfter = reference.id;
    try {
      const row = await loadResult(this.store, reference.id, { includeFiles: false });
      if (!row) continue;
      const task = await this.store.task(row.identity.taskId);
      const session = this.sessions.get(row.identity.sessionId);
      // Give the healthy worker's three bounded callback attempts time to finish.
      // Interrupted tasks and stopped/restarted sandboxes need no delivery grace.
      if (
        Date.now() - row.readyAt < 60_000 &&
        task.status === 'running' &&
        task.attemptId === row.identity.attemptId &&
        task.executionId === row.identity.executionId &&
        session &&
        !session.stopped &&
        session.mode === 'agent' &&
        session.activeTaskId === task.id &&
        session.epoch === row.identity.desktopEpoch
      )
        continue;
      await settle.call(this, row.identity.taskId, row.id, row.digest, true);
    } catch {
      await this.deps.assertMembership?.();
    }
  }
  // Older releases marked the result delivered before its separate journal callback arrived.
  // Revisit those exact pending tool intents fairly; failed bindings remain untouched.
  const after = deliveredScanAfter.get(this.store);
  const query = (cursor?: string) =>
    this.store.query<{ id: string; task_id: string; digest: string }>(
      `SELECT o.id,o.task_id,o.digest FROM result_outbox o JOIN tasks t ON t.id=o.task_id
     WHERE o.delivered_at IS NOT NULL AND t.json->'recovery'->>'pending' LIKE 'tool:%'
       AND ($1::uuid IS NULL OR o.id>$1::uuid) ORDER BY o.id LIMIT 25`,
      [cursor ?? null],
    );
  let delivered = await query(after);
  if (!delivered.length && after) {
    deliveredScanAfter.delete(this.store);
    delivered = await query();
  }
  for (const reference of delivered) {
    if (this.closing) return;
    deliveredScanAfter.set(this.store, reference.id);
    try {
      // Many delivered results may belong to a task with one pending call.
      // Match using database records before reading any external file bundle.
      const matches = await this.atomic(async () => {
        const { task, row, operation } = await saved.call(
          this,
          reference.task_id,
          reference.id,
          false,
        );
        return !!(await matchingJournalEntry.call(this, task, row, operation));
      });
      if (matches) await settle.call(this, reference.task_id, reference.id, reference.digest, true);
    } catch {
      await this.deps.assertMembership?.();
    }
  }
}

/** A worker can report delivery failure without converting a returned result into unknown execution. */
export async function resultFailureMessage(
  this: AccessContext & Pick<Lab, 'sessions'>,
  task: TaskRecord,
  input: Record<string, unknown>,
): Promise<string | undefined> {
  const failure = input.resultFailure;
  if (
    input.error !== true ||
    !isRecord(failure) ||
    Object.keys(failure).some((key) => !['callId', 'state', 'resultId', 'digest'].includes(key)) ||
    typeof failure.callId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,150}$/.test(failure.callId) ||
    (task.recovery?.pending && !task.recovery.pending.startsWith('tool:'))
  )
    return;
  const op = await this.store.skillOperation(task.id, failure.callId);
  if (
    !op ||
    op.taskId !== task.id ||
    op.callId !== failure.callId ||
    op.attemptId !== input.attemptId ||
    op.executionId !== input.executionId ||
    !sameAuthorization(task.authorization, this.config.tenantScope) ||
    task.deletedAt
  )
    return;
  if (failure.resultId !== undefined && failure.resultId !== op.resultId) return;
  if (
    failure.state === 'saved' &&
    typeof failure.resultId === 'string' &&
    typeof failure.digest === 'string'
  ) {
    const { row } = await saved.call(this, task.id, failure.resultId, false);
    if (row.digest !== failure.digest) return;
    return `The command result was saved, but delivery to the task could not be confirmed. The command was not run again. [View saved result](${resultLink.call(this, task.id, row.id)})`;
  }
  if (failure.digest !== undefined || !['reserved', 'running'].includes(op.status)) return;
  if (failure.state === 'save_unconfirmed' && op.status === 'running')
    return 'The command returned a result, but saving it could not be confirmed. The sandbox was kept and the command was not run again.';
  if (failure.state === 'not_executed') {
    await this.store.saveSkillOperation({
      ...op,
      status: 'failed',
      result: { error: 'The command was not executed.' },
    });
    const session = this.sessions.get(op.sessionId ?? task.sessionId ?? '');
    if (session?.skillBusy?.taskId === task.id && session.skillBusy.callId === failure.callId)
      session.skillBusy = null;
    return 'The command did not start: preparing its result storage or rechecking the task failed first. Nothing ran and nothing was retried, so running it again is safe.';
  }
}
