import { defaultAvatar, normalizeAvatar } from '../../shared/contracts/avatar.ts';
import {
  describeAppearance,
  normalizeBotCustomization,
  normalizeBotTarget,
} from '../../shared/contracts/bot-customization.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import {
  CORE_TOOL_CATALOG,
  effectiveToolPolicy,
  normalizeEnabledTools,
} from '../../shared/contracts/tool-capability.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import { RECOVERY_PREFIX, recoveryHash } from '../recovery/service.ts';
import type { Lab } from '../lab.ts';
import { text } from '../store.ts';
import { prepareBotProfileUpdate } from './bots.ts';
import { editBotSkills } from '../storage/bot-skill-edits.ts';
import type { Store } from '../store.ts';

export async function getBotSetup(store: Store, task: TaskRecord, args: unknown) {
  if (!isRecord(args) || Object.keys(args).some((key) => key !== 'botId'))
    throw new Error('Invalid bot lookup fields');
  const botId = normalizeBotTarget(args.botId) ?? task.botId;
  const bot = await store.bot(botId);
  return {
    botId,
    name: bot.name,
    instructions: bot.instructions,
    appearance: describeAppearance(bot.avatar ?? defaultAvatar(botId)),
    enabledTools: bot.enabledTools,
    toolPolicyRevision: bot.toolPolicyRevision,
    availableTools: CORE_TOOL_CATALOG,
    skills: await store.skills(botId),
  };
}

// The shared taskTool entry point authorizes the worker and epoch and wraps
// this mutation and its receipt in one transaction.
export async function updateBotFromTask(
  context: Pick<Lab, 'store' | 'atomic' | 'deps' | 'desktop'>,
  task: TaskRecord,
  args: unknown,
  callId: string,
) {
  const { store } = context;
  text(callId, 'Tool call ID', 150);
  if (callId.startsWith(RECOVERY_PREFIX)) throw new Error('Reserved tool call ID');
  const input = normalizeBotCustomization(args);
  const root = task.rootId && task.rootId !== task.id ? await store.task(task.rootId) : task;
  if (root.routine?.kind === 'scheduled')
    throw new Error('Scheduled work and its handoffs cannot customize bots');
  const botId = input.botId ?? task.botId;
  const fingerprint = recoveryHash({ ...input, botId });
  const receiptId = `update-bot:${callId}`;
  const previous = await store.receipt<{
    fingerprint: string;
    result: Awaited<ReturnType<typeof getBotSetup>> & { message: string };
  }>(task.id, receiptId);
  if (previous) {
    if (previous.fingerprint !== fingerprint)
      throw new Error('Bot customization call input changed');
    return { result: previous.result, interruptedTaskIds: new Array<string>() };
  }
  const bot = await store.bot(botId);
  const enabled = effectiveToolPolicy(task, await store.bot(task.botId));
  if (input.enableTools.some((id) => !enabled.includes(id)))
    throw new Error(
      'Bots can only grant tools enabled for this task. Enable additional tools in the bot’s settings.',
    );
  const avatar = normalizeAvatar({ ...(bot.avatar ?? defaultAvatar(botId)), ...input.avatar });
  if (input.instructions !== undefined && input.expectedInstructions !== bot.instructions)
    throw new Error('Instructions changed. Read get_bot again before updating them.');
  if (
    (input.saveSkills.length || input.copySkills.length || input.removeSkills.length) &&
    context.desktop(botId)?.skillBusy
  )
    throw new Error(
      'Wait for the target bot’s active sandbox operation before changing its skills',
    );
  await editBotSkills(store, task.botId, botId, input, { taskId: task.id, callId });
  const enabledTools = normalizeEnabledTools([
    ...bot.enabledTools.filter((id) => !input.disableTools.includes(id)),
    ...input.enableTools,
  ]);
  const change = await prepareBotProfileUpdate.call(context, botId, {
    name: input.name ?? bot.name,
    instructions: input.instructions ?? bot.instructions,
    ...(input.avatar ? { avatar } : {}),
    enabledTools,
    expectedToolPolicyRevision: bot.toolPolicyRevision,
  });
  const message = `Updated ${change.bot.name}. New tool grants apply to new tasks. Any work affected by revoked tools was stopped. Skill files will be restored before the next sandbox command.`;
  const result = { ...(await getBotSetup(store, task, { botId })), message };
  await store.saveReceipt(task.id, receiptId, { fingerprint, result });
  if (change.interruptedTaskIds.includes(task.id))
    await store.chat(task.botId, 'system', `${message} Send a new message to continue.`, {
      taskId: task.id,
    });
  return { result, terminate: change.terminate, interruptedTaskIds: change.interruptedTaskIds };
}
