import { createHash } from 'node:crypto';
import type { Authorization, BotRecord, TaskRecord } from '../../shared/contracts/entities.ts';
import { effectiveToolPolicy } from '../../shared/contracts/tool-capability.ts';
import type { Store } from '../store.ts';
import type { RecoveryReceipt } from './protocol.ts';
import { RECOVERY_PREFIX, recoveryHash, recoveryModelConfiguration } from './service.ts';
import { continuationCandidate } from './eligibility.ts';

/** Authoritative continuation checks. The runtime calls this inside its guarded transaction. */
export async function checkContinuation(
  store: Pick<Store, 'bot' | 'tasks' | 'receipt'>,
  task: TaskRecord,
  revision: unknown,
  authorization: Authorization | undefined,
  workspaceBusy: (botId: string) => boolean,
): Promise<BotRecord> {
  const candidate = continuationCandidate(task);
  if (!candidate.canResume) throw new Error(candidate.reason);
  if (revision !== task.recovery?.revision)
    throw new Error('Task recovery request is stale or unavailable');
  if (
    authorization &&
    (['userId', 'workspaceId', 'authorizationVersion'] as const).some(
      (key) => task.authorization?.[key] !== authorization[key],
    )
  )
    throw new Error('Bot Hub authorization changed');
  const bot = await store.bot(task.botId);
  if (
    (await store.tasks(task.botId)).some(
      (t) => t.id !== task.id && ['queued', 'dispatching', 'running'].includes(t.status),
    )
  )
    throw new Error('Another task is pending for this bot');
  if (workspaceBusy(task.botId)) throw new Error('The previous desktop operation has not drained');
  effectiveToolPolicy(task, bot);
  const { version, catalogVersion, botRevision, enabledTools } = task.toolPolicy!;
  const configVersion = createHash('sha256')
    .update(
      JSON.stringify({
        instructions: bot.instructions || '',
        toolPolicy: { version, catalogVersion, botRevision, enabledTools },
      }),
    )
    .digest('hex');
  if (configVersion !== task.configVersion)
    throw new Error('Bot instructions changed; send a new task');
  const checkpoint = await store.receipt<RecoveryReceipt>(task.id, RECOVERY_PREFIX + 'checkpoint');
  if (!checkpoint?.value) throw new Error('No confirmed checkpoint exists');
  if (checkpoint.value.turn >= 40)
    throw new Error('The model turn budget is exhausted; send a new task');
  if (
    task.recovery?.modelFingerprint !==
    recoveryHash(recoveryModelConfiguration(task.recovery?.modelConfiguration))
  )
    throw new Error('Saved model configuration is unavailable; send a new task');
  return bot;
}
