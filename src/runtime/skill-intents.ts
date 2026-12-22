import type { Lab } from '../lab.ts';
import { workerInput, stringValue } from '../input.ts';
import { isRecord, record } from '../../shared/contracts/validation.ts';
import { assertNotQuarantined, RECOVERY_PREFIX, recoveryHash } from '../recovery/service.ts';

type Context = Pick<
  Lab,
  'config' | 'store' | 'authorizeRun' | 'authorizeTask' | 'session' | 'skillStart'
>;

/** Resolve a current, journaled tool intent; the callback never carries shell source. */
export async function skillStartReference(this: Context, taskId: string, value: unknown) {
  if (!this.config.durableResultStorage) throw new Error('Stored skill intents are unavailable');
  const input = workerInput(value);
  if (
    Object.keys(input).some((key) => !['callId', 'attemptId', 'executionId', 'epoch'].includes(key))
  )
    throw new Error('Skill intent transport accepts references only');
  const callId = stringValue(input.callId, 'Tool call ID');
  const task = await this.authorizeRun(taskId, input);
  assertNotQuarantined(task);
  if (task.sessionId)
    await this.authorizeTask(this.session(task.sessionId), taskId, task.desktopEpoch);
  const pending = task.recovery?.pending;
  const match = /^tool:(\d{1,3}):(\d{1,3})$/.exec(pending ?? '');
  if (
    !match ||
    task.recovery?.version !== 1 ||
    task.recovery.status !== 'active' ||
    !task.attemptId ||
    !task.executionId
  )
    throw new Error('No current skill intent');
  const receipt = record(await this.store.receipt(task.id, RECOVERY_PREFIX + pending));
  const model = record(await this.store.receipt(task.id, RECOVERY_PREFIX + `model:${match[1]}`));
  const content = record(model.result).content;
  if (
    receipt.status !== 'pending' ||
    receipt.deliveryVersion !== 2 ||
    receipt.attemptId !== task.attemptId ||
    receipt.executionId !== task.executionId ||
    model.status !== 'completed' ||
    !Array.isArray(content)
  )
    throw new Error('Skill intent is stale or unconfirmed');
  const calls: unknown[] = content.filter(
    (part: unknown) => isRecord(part) && part.type === 'tool_use',
  );
  const call = record(calls[Number(match[2])]);
  if (call.id !== callId || recoveryHash(call) !== receipt.hash || !isRecord(call.input))
    throw new Error('Skill intent does not match its journal');
  // Reuse all permission, action-review and reservation guards. This is an
  // explicit single-shot worker request, never reconciliation or execution replay.
  return this.skillStart(taskId, {
    ...input,
    name: call.name,
    args: call.input,
  });
}
