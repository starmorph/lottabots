import { enqueueNotification } from '../notifications/events.ts';
import { randomUUID } from 'node:crypto';
import { persistReplyParts } from './reply-parts.ts';
import { debugTrace } from '../../shared/contracts/debug-trace.ts';
import type { ChatRecord, EventRecord, TaskRecord } from '../../shared/contracts/entities.ts';
import {
  MAX_MESSAGE_REACTIONS,
  normalizeReaction,
  REACTABLE_MESSAGE_KINDS,
} from '../../shared/contracts/message.ts';
import { isInteger, record } from '../../shared/contracts/validation.ts';
import { activityMetadata } from '../activity.ts';
import { noteIncomingChat } from '../chat-read-state.ts';
import type { Store } from '../store.ts';
import { text } from '../store.ts';
type Context = Pick<
  Store,
  'saveBot' | 'query' | 'transaction' | 'chatMessage' | 'bot' | 'saveTask' | 'chat'
>;
export async function chats(this: Context, botId: string, limit = 500): Promise<ChatRecord[]> {
  return (
    await this.query<{ json: import('../../shared/contracts/entities.ts').ChatRecord }>(
      'SELECT json FROM (SELECT seq,json FROM chats WHERE bot_id=$1 ORDER BY seq DESC LIMIT $2) recent ORDER BY seq',
      [botId, limit],
    )
  ).map((r) => r.json);
}
export async function chatMessage(this: Context, botId: string, id: string): Promise<ChatRecord> {
  text(id, 'Message ID', 120);
  const [row] = await this.query<{ json: import('../../shared/contracts/entities.ts').ChatRecord }>(
    'SELECT json FROM chats WHERE bot_id=$1 AND id=$2',
    [botId, id],
  );
  if (!row) throw new Error('Message not found');
  return row.json;
}
export async function setReaction(
  this: Context,
  botId: string,
  messageId: string,
  emoji: string,
  active: boolean,
) {
  emoji = normalizeReaction(emoji);
  if (typeof active !== 'boolean') throw new Error('Reaction active must be a boolean');
  return this.transaction(async () => {
    const message = await this.chatMessage(botId, messageId);
    if (!REACTABLE_MESSAGE_KINDS.has(message.kind))
      throw new Error('This message cannot receive reactions');
    const reactions = new Set(message.reactions || []);
    if (active) reactions.add(emoji);
    else reactions.delete(emoji);
    if (reactions.size > MAX_MESSAGE_REACTIONS)
      throw new Error('This message has too many reactions');
    const updated = { ...message, reactions: [...reactions] };
    await this.query('UPDATE chats SET json=$3 WHERE bot_id=$1 AND id=$2', [
      botId,
      messageId,
      updated,
    ]);
    return updated;
  });
}
export async function chat(
  this: Context,
  botId: string,
  kind: string,
  content: unknown,
  extra: Partial<ChatRecord> = {},
) {
  return this.transaction(async () => {
    const bot = await this.bot(botId);
    const row = {
      id: randomUUID(),
      time: Date.now(),
      kind,
      content: String(content).slice(0, 40000),
      ...extra,
    };
    await this.query('INSERT INTO chats(id,bot_id,json) VALUES ($1,$2,$3)', [row.id, botId, row]);
    await noteIncomingChat(this, bot, row);
    // Task replies are coalesced with completion in finishTask, never stream/commentary alerts.
    if (kind === 'assistant' && !row.taskId && row.streamState !== 'interrupted')
      await enqueueNotification(this, {
        id: `chat:${row.id}`,
        botId,
        kind: row.reminderId ? 'reminder' : 'reply',
      });
    return row;
  });
}
export async function event(
  this: Context,
  botId: string,
  kind: string,
  content: unknown,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  return this.transaction(async () => {
    const [owner] = await this.query<{
      json: import('../../shared/contracts/entities.ts').BotRecord;
    }>('SELECT json FROM bots WHERE id=$1', [botId]);
    if (owner?.json.deletedAt) return;
    if (kind === 'debug' && !owner?.json.debugEnabled) return;
    const extra: Partial<EventRecord> =
      kind === 'activity'
        ? activityMetadata(metadata)
        : kind === 'debug'
          ? { trace: debugTrace(metadata) }
          : {};
    if (typeof metadata.taskId === 'string' && metadata.taskId.length <= 100)
      extra.taskId = metadata.taskId;
    const row = {
      id: randomUUID(),
      time: Date.now(),
      kind,
      content: ['activity', 'debug'].includes(kind) ? '' : String(content).slice(0, 3000),
      ...extra,
    };
    await this.query('INSERT INTO events(bot_id,json) VALUES ($1,$2)', [botId, row]);
    if (kind === 'debug')
      await this.query(
        "DELETE FROM events WHERE bot_id=$1 AND json->>'kind'='debug' AND seq NOT IN (SELECT seq FROM events WHERE bot_id=$1 AND json->>'kind'='debug' ORDER BY seq DESC LIMIT 200)",
        [botId],
      );
    else
      await this.query(
        "DELETE FROM events WHERE bot_id=$1 AND json->>'kind'<>'debug' AND seq NOT IN (SELECT seq FROM events WHERE bot_id=$1 AND json->>'kind'<>'debug' ORDER BY seq DESC LIMIT 100)",
        [botId],
      );
  });
}
export async function events(this: Context, botId: string): Promise<EventRecord[]> {
  return (
    await this.query<{ json: import('../../shared/contracts/entities.ts').EventRecord }>(
      'SELECT json FROM events WHERE bot_id=$1 ORDER BY seq',
      [botId],
    )
  ).map((r) => r.json);
}
export async function updateReply(
  this: Context,
  task: TaskRecord,
  content: unknown,
  metadata: unknown = {},
): Promise<void> {
  const { turn, state, modelAttempt } = record(metadata);
  if (
    !isInteger(turn) ||
    turn < 0 ||
    turn >= 40 ||
    typeof state !== 'string' ||
    !['streaming', 'commentary', 'complete'].includes(state) ||
    typeof content !== 'string' ||
    content.length > 40000 ||
    (modelAttempt !== undefined &&
      (!isInteger(modelAttempt) || modelAttempt < 0 || modelAttempt > 2))
  )
    throw new Error('Invalid reply update');
  return this.transaction(async () => {
    const previous = task.partialReply;
    const sameTurn = previous?.turn === turn;
    const previousAttempt = sameTurn ? previous.modelAttempt : undefined;
    if (
      sameTurn &&
      ((modelAttempt !== undefined && modelAttempt < (previousAttempt ?? 0)) ||
        (state === 'streaming' && previousAttempt !== undefined && modelAttempt === undefined))
    )
      throw new Error('Reply model attempt is stale');
    const reset =
      state === 'streaming' &&
      content === '' &&
      modelAttempt !== undefined &&
      modelAttempt > (previousAttempt ?? 0);
    if (sameTurn && modelAttempt !== undefined && modelAttempt > (previousAttempt ?? 0) && !reset)
      throw new Error('Reply model attempt must start with an empty reset');
    // A confirmed model result may be replayed after its chat event committed.
    // Only exact completed duplicates are no-ops; streamed text never rewinds.
    if (
      task.recovery &&
      previous?.turn === turn &&
      previous.text === content &&
      previous.state === 'complete' &&
      state !== 'streaming'
    )
      return;
    const resumedFinal =
      (task.recovery?.resumeCount ?? 0) > 0 &&
      previous?.turn === turn &&
      previous.state === 'interrupted' &&
      state !== 'streaming';
    if (
      (previous && (turn < previous.turn || turn > previous.turn + 1)) ||
      (!previous && turn !== 0) ||
      (previous?.turn === turn && previous.state !== 'streaming' && !resumedFinal)
    )
      throw new Error('Reply turn is stale');
    if (sameTurn && state === 'streaming' && !reset && !content.startsWith(previous.text))
      throw new Error('Reply text cannot rewind');
    const reply = {
      id: `reply-${task.id}-${turn}`,
      text: content,
      turn,
      state: state === 'streaming' ? 'streaming' : 'complete',
      updatedAt: Date.now(),
      ...((modelAttempt ?? previousAttempt) === undefined
        ? {}
        : { modelAttempt: modelAttempt ?? previousAttempt }),
    };
    await this.saveTask({ ...task, partialReply: reply });
    if (state === 'commentary' && content)
      await persistReplyParts(this, task, content, {
        baseId: reply.id,
        state: 'complete',
        allowReplace: resumedFinal,
      });
  });
}
