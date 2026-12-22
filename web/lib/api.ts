import type { Bot } from '../../shared/contracts/workspace.ts';
export type {
  Artifact,
  ReplySnapshot,
  Task,
  Chat,
  Desktop,
  Skill,
  Bot,
  DebugTrace,
  BotEvent,
  Workspace,
} from '../../shared/contracts/workspace.ts';
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
export function status(bot: Bot) {
  if (bot.desktop?.agentBusy) return 'Working';
  if (bot.paused) return 'Paused';
  if (bot.desktop?.status === 'ready') return 'Ready';
  if (['starting', 'dispatch-unknown'].includes(bot.desktop?.status || '')) return 'Starting';
  return 'Desktop off';
}
