import { defaultAvatar, normalizeAvatar } from '../../shared/contracts/avatar.ts';
import { normalizeBotCreation } from '../../shared/contracts/bot-creation.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import { effectiveToolPolicy } from '../../shared/contracts/tool-capability.ts';
import { recoveryHash } from '../recovery/service.ts';
import type { Store } from '../store.ts';

// Called only after the shared worker/task/epoch guards in taskTool. The bot,
// copied skill files, greeting and receipt commit together in that same transaction.
export async function createBotFromTask(
  store: Store,
  task: TaskRecord,
  args: unknown,
  callId: string,
) {
  const input = normalizeBotCreation(args);
  const root = task.rootId && task.rootId !== task.id ? await store.task(task.rootId) : task;
  if (root.routine?.kind === 'scheduled')
    throw new Error('Scheduled work and its handoffs cannot create bots');
  const enabled = effectiveToolPolicy(task, await store.bot(task.botId));
  if (input.enabledTools.some((id) => !enabled.includes(id)))
    throw new Error(
      'New bots can only receive tools enabled for this task. The user can enable additional tools in the new bot’s settings.',
    );
  const fingerprint = recoveryHash(input);
  const receiptId = `create-bot:${callId}`;
  const previous = await store.receipt<{
    fingerprint: string;
    result: Awaited<ReturnType<typeof creationResult>>;
  }>(task.id, receiptId);
  if (previous) {
    if (previous.fingerprint !== fingerprint) throw new Error('Bot creation call input changed');
    return previous.result;
  }
  const available = await store.skills(task.botId, true);
  const skills = input.copySkills.map((name) => {
    const skill = available.find((item) => item.name === name);
    if (!skill) throw new Error(`Skill is not installed for this bot: ${name}`);
    return skill;
  });
  const { copySkills: _copySkills, appearance, ...profile } = input;
  const requestId = `tool-bot:${recoveryHash([task.id, callId])}`;
  const bot = await store.createBot(
    {
      ...profile,
      ...(appearance
        ? { avatar: normalizeAvatar({ ...defaultAvatar(requestId), ...appearance }) }
        : {}),
    },
    requestId,
  );
  for (const skill of skills.filter((item) => !item.bundled))
    await store.installSkills(bot.id, [skill], {
      source: skill.source,
      revision: skill.revision ?? undefined,
      taskId: task.id,
      callId,
    });
  await store.chat(bot.id, 'assistant', `Hi, I’m ${bot.name}! What would you like to work on?`);
  const result = creationResult(
    bot,
    skills.map((skill) => skill.name),
  );
  await store.saveReceipt(task.id, receiptId, { fingerprint, result });
  return result;
}

function creationResult(
  bot: Pick<
    import('../../shared/contracts/entities.ts').BotRecord,
    'id' | 'name' | 'instructions' | 'enabledTools'
  >,
  skills: string[],
) {
  return {
    botId: bot.id,
    name: bot.name,
    instructions: bot.instructions,
    enabledTools: bot.enabledTools,
    skills,
    message:
      'Created and ready in the sidebar. No task or sandbox was started. Bundled Render skills are included; credentials and connections must be configured separately for this bot.',
  };
}
