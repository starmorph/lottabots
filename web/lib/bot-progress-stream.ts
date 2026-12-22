import { parseLiveChanges, type LiveChange } from '../../shared/contracts/live-changes.ts';
import {
  BOT_PROGRESS_MAX_BYTES,
  parseBotProgress,
  type BotProgress,
} from '../../shared/contracts/bot-progress.ts';
import type { VisibleBotProgress } from './bot-progress.ts';

/** Decode server snapshots across arbitrary network chunk boundaries. Every
 * callback remains bound to the private session that opened this response. */
export async function readBotProgressStream(
  response: Response,
  {
    signal,
    assertActive,
    onProgress,
    onChanges,
    onRefresh,
    onUnauthorized,
  }: {
    signal: AbortSignal;
    assertActive: () => void;
    onChanges?: (changes: LiveChange[]) => void;
    onProgress: (progress: BotProgress) => void;
    onRefresh: () => void;
    onUnauthorized: () => void;
  },
): Promise<void> {
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get('content-type')?.startsWith('text/event-stream')
  )
    throw new Error('Bot progress stream unavailable');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encoder = new TextEncoder();
  let buffer = '';
  const active = () => {
    signal.throwIfAborted();
    assertActive();
  };
  const cancelled = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancelled, { once: true });
  try {
    while (true) {
      active();
      const next = await reader.read();
      active();
      if (next.done) {
        buffer += decoder.decode();
        if (buffer.trim()) throw new Error('Bot progress stream was truncated');
        return;
      }
      buffer += decoder.decode(next.value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary);
        if (encoder.encode(frame).byteLength > BOT_PROGRESS_MAX_BYTES)
          throw new Error('Bot progress frame exceeds limit');
        buffer = buffer.slice(boundary + 2);
        let event = '',
          data = '';
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          if (line.startsWith('data:')) data += `${data ? '\n' : ''}${line.slice(5).trimStart()}`;
        }
        active();
        if (event === 'session-invalid') {
          onUnauthorized();
          return;
        }
        if (event === 'refresh') onRefresh();
        if (event === 'changes' && onChanges) onChanges(parseLiveChanges(JSON.parse(data)));
        if (event === 'progress') {
          const decoded: unknown = JSON.parse(data);
          onProgress(parseBotProgress(decoded));
        }
      }
      if (encoder.encode(buffer).byteLength > BOT_PROGRESS_MAX_BYTES)
        throw new Error('Bot progress frame exceeds limit');
    }
  } finally {
    signal.removeEventListener('abort', cancelled);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Retain the visible partial through terminal headers and read-only reconnects.
 * A new resume generation owns its own text and must never inherit an old reply. */
export function retainBotProgress(
  previous: VisibleBotProgress | null,
  next: BotProgress,
): VisibleBotProgress {
  if (!previous || previous.botId !== next.botId) return next;
  const oldTasks = new Map(previous.tasks.map((task) => [task.id, task]));
  return {
    ...next,
    tasks: next.tasks.map((task) => {
      const old = oldTasks.get(task.id);
      if (!old) return task;
      if (old.resumeCount > task.resumeCount) return old;
      if (old.resumeCount !== task.resumeCount || !old.partialReply) return task;
      if (!task.partialReply)
        return { ...task, partialReply: old.partialReply, priorPartial: old.priorPartial };
      const a = old.partialReply,
        b = task.partialReply;
      const older =
        b.turn < a.turn ||
        (b.turn === a.turn &&
          ((b.modelAttempt ?? 0) < (a.modelAttempt ?? 0) ||
            ((b.modelAttempt ?? 0) === (a.modelAttempt ?? 0) &&
              (b.updatedAt < a.updatedAt ||
                (a.state !== 'streaming' && b.state === 'streaming') ||
                (b.state === 'streaming' && !b.text.startsWith(a.text))))));
      return {
        ...task,
        partialReply: older ? a : b,
        priorPartial: b.turn > a.turn && a.text ? a : old.priorPartial,
      };
    }),
  };
}
