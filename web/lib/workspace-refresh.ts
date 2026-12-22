import { ApiError, type Bot, type Task } from './api.ts';

type RefreshBot = Pick<Bot, 'paused' | 'deletingAt' | 'workspace' | 'desktop'> & {
  tasks: readonly Pick<Task, 'status'>[];
};

/** Repair missed hints while connected. Preserve fast polling during an
 * outage and when the server does not advertise workspace events. */
export function workspaceRefreshInterval(
  bots: readonly RefreshBot[] | undefined,
  error: Error | null,
  connected: boolean,
  repairMs = 0,
): number | false {
  if (error instanceof ApiError && error.status === 401) return false;
  if (!bots || error) return 1500;
  if (
    bots.some(
      (bot) =>
        !bot.paused &&
        bot.tasks.some((task) => ['running', 'dispatching', 'queued'].includes(task.status)),
    )
  )
    return repairMs ? Math.round(repairMs / 3) : connected ? 1500 : 250;
  if (
    bots.some(
      (bot) =>
        bot.deletingAt ||
        bot.desktop?.agentBusy ||
        bot.desktop?.draining ||
        bot.desktop?.status === 'ready' ||
        [bot.desktop?.status, bot.workspace?.status].some(
          (status) => status === 'starting' || status === 'dispatch-unknown',
        ),
    )
  )
    return 1500;
  return repairMs || 5000;
}
