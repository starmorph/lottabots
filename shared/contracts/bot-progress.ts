import type { PartialReply } from './entities.ts';
import { isInteger, isRecord } from './validation.ts';

export type TaskProgress = {
  id: string;
  status: string;
  resumeCount: number;
  partialReply?: PartialReply;
};
export type BotProgress = { version: 1; botId: string; tasks: TaskProgress[] };
export const BOT_PROGRESS_MAX_BYTES = 1_000_000;

const statuses = new Set([
  'queued',
  'dispatching',
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
function invalid(): never {
  throw new Error('Invalid bot progress');
}
function identifier(value: unknown): string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value) ? value : invalid();
}
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  return isInteger(value) && value >= 0 && value <= max ? value : invalid();
}
function partial(value: unknown, taskId: string): PartialReply {
  if (!isRecord(value)) return invalid();
  const turn = integer(value.turn, 39);
  if (
    value.id !== `reply-${taskId}-${turn}` ||
    typeof value.text !== 'string' ||
    value.text.length > 40_000 ||
    typeof value.state !== 'string' ||
    !['streaming', 'complete', 'interrupted'].includes(value.state)
  )
    return invalid();
  return {
    id: value.id,
    text: value.text,
    state: value.state,
    turn,
    updatedAt: integer(value.updatedAt),
    ...(value.modelAttempt === undefined ? {} : { modelAttempt: integer(value.modelAttempt, 2) }),
  };
}

/** Progress carries presentation only; current server authorization still owns every action. */
export function parseBotProgress(value: unknown): BotProgress {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Array.isArray(value.tasks) ||
    value.tasks.length > 20
  )
    return invalid();
  const seen = new Set<string>();
  return {
    version: 1,
    botId: identifier(value.botId),
    tasks: value.tasks.map((raw: unknown): TaskProgress => {
      if (!isRecord(raw) || typeof raw.status !== 'string' || !statuses.has(raw.status))
        return invalid();
      const id = identifier(raw.id);
      if (seen.has(id)) return invalid();
      seen.add(id);
      return {
        id,
        status: raw.status,
        resumeCount: integer(raw.resumeCount),
        ...(raw.partialReply === undefined ? {} : { partialReply: partial(raw.partialReply, id) }),
      };
    }),
  };
}
