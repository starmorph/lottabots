import type { BotProgress } from '../../shared/contracts/bot-progress.ts';
import type { PartialReply } from '../../shared/contracts/entities.ts';
import type { Workspace } from '../../shared/contracts/workspace.ts';

const active = new Set(['queued', 'dispatching', 'running']);
/** Client-only carry: never inserted into canonical, actionable chat rows. */
export type VisibleBotProgress = Omit<BotProgress, 'tasks'> & {
  tasks: Array<BotProgress['tasks'][number] & { priorPartial?: PartialReply }>;
};
function newer(next: PartialReply, previous: PartialReply | undefined): boolean {
  if (!previous) return true;
  if (next.turn !== previous.turn) return next.turn > previous.turn;
  if ((next.modelAttempt ?? 0) !== (previous.modelAttempt ?? 0))
    return (next.modelAttempt ?? 0) > (previous.modelAttempt ?? 0);
  if (previous.state !== 'streaming') return false;
  if (next.updatedAt < previous.updatedAt) return false;
  if (next.state === 'streaming' && !next.text.startsWith(previous.text)) return false;
  return next.text !== previous.text || next.state !== previous.state;
}

/** Overlay only the selected bot's current execution. Canonical terminal state
 * wins; streamed terminal text stays visible until its saved chat row arrives. */
export function mergeBotProgress(
  workspace: Workspace | undefined,
  progress: VisibleBotProgress | null,
): Workspace | undefined {
  if (!workspace || !progress) return workspace;
  let changed = false;
  const updates = new Map(progress.tasks.map((task) => [task.id, task]));
  const bots = workspace.bots.map((bot) => {
    if (bot.id !== progress.botId || bot.paused) return bot;
    let botChanged = false;
    const tasks = bot.tasks.map((task) => {
      const update = updates.get(task.id);
      if (
        !update ||
        !active.has(task.status) ||
        (task.recovery?.resumeCount ?? 0) !== update.resumeCount ||
        !update.partialReply
      )
        return task;
      // Keep the preceding commentary visible while the workspace read catches
      // up. The next turn continues accumulating in the separate push snapshot.
      const partial =
        update.priorPartial && !bot.chats.some((chat) => chat.id === update.priorPartial?.id)
          ? update.priorPartial
          : update.partialReply;
      if (!newer(partial, task.partialReply)) return task;
      botChanged = true;
      return { ...task, status: 'running', partialReply: partial };
    });
    if (!botChanged) return bot;
    changed = true;
    return { ...bot, tasks };
  });
  return changed ? { ...workspace, bots } : workspace;
}
