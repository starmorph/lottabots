import { replyPartId, splitReplyParts } from '../../shared/contracts/reply-parts.ts';
import { orderQueuedPrompts, queuedTasks } from '../../shared/contracts/task-queue.ts';
import type { Bot, Chat } from './api.ts';

export type PendingMessage = Chat & { clientRequestId: string };
/** A message waiting behind other work. Unconfirmed sends have no task to act on yet. */
export type QueuedMessage = { chat: Chat; taskId?: string };

const liveTask = (status: string) => status === 'running' || status === 'dispatching';

/**
 * Your messages that wait behind other work, in the order they will run. An idle
 * bot's next message is already starting, so it stays in the conversation.
 */
function waitingTaskIds(bot: Bot): string[] {
  const queued = queuedTasks(bot.tasks);
  if (!bot.paused && !bot.tasks.some((task) => liveTask(task.status))) queued.shift();
  return queued.filter((task) => !task.parentId).map((task) => task.id);
}

/** Unconfirmed sends join the queue whenever the bot already has work ahead of them. */
function sendsQueue(bot: Bot): boolean {
  return bot.paused || bot.tasks.some((task) => task.status === 'queued' || liveTask(task.status));
}

export function queuedMessages(bot: Bot, pending: PendingMessage[] = []): QueuedMessage[] {
  const queued = waitingTaskIds(bot).flatMap((taskId) => {
    const chat = bot.chats.find((chat) => chat.kind === 'user' && chat.taskId === taskId);
    return chat ? [{ chat, taskId }] : [];
  });
  const unconfirmed = sendsQueue(bot)
    ? pending
        .filter((message) => !messageConfirmed(bot.chats, message))
        .map((chat) => ({ chat }))
    : [];
  return [...queued, ...unconfirmed];
}

/** Only adjacent parts of a known reply join, and never across the unread boundary. */
export function joinedReply(
  previous: Chat | undefined,
  next: Chat | undefined,
  unreadId?: string,
): boolean {
  return !!(
    previous?.kind === 'assistant' &&
    next?.kind === 'assistant' &&
    previous.taskId &&
    previous.taskId === next.taskId &&
    next.id !== unreadId
  );
}

/** A collapsed save event anchors unread state to the next visible saved message. */
export function visibleUnreadMessage(
  chats: Chat[],
  messages: Chat[],
  unreadId?: string | null,
): string | undefined {
  const visible = new Set(messages.map((message) => message.id));
  const index = chats.findIndex((chat) => chat.id === unreadId);
  return index >= 0
    ? chats.slice(index).find((chat) => visible.has(chat.id))?.id
    : messages.find((chat) => chat.kind !== 'user')?.id;
}

export function messageConfirmed(chats: Chat[], pending: PendingMessage): boolean {
  return chats.some(
    (chat) =>
      chat.kind === 'user' &&
      (chat.clientRequestId === pending.clientRequestId ||
        (!!pending.taskId && chat.taskId === pending.taskId)),
  );
}

/** Virtual stream parts are readable, but reply/reaction requests need a persisted row. */
export function isReply(chat: Chat): boolean {
  return chat.kind === 'assistant' || chat.kind === 'handoff-result';
}

export function actionableReply(chats: Chat[], id: string): Chat | undefined {
  return chats.find((chat) => chat.id === id && isReply(chat));
}

/** Stream parts share their eventual persisted IDs, including unread-position anchors. */
export function conversationMessages(bot: Bot, pending: PendingMessage[] = []): Chat[] {
  // Once a reply owns an output, its earlier save event no longer needs a second card.
  // Keep this in the projection: persisted events and task results remain untouched.
  const replyFiles = new Map<string, Set<string>>();
  for (const chat of bot.chats) {
    if (!chat.taskId || chat.kind !== 'assistant' || chat.streamState === 'streaming') continue;
    const ids = replyFiles.get(chat.taskId) ?? new Set<string>();
    for (const id of chat.artifactIds ?? []) ids.add(id);
    replyFiles.set(chat.taskId, ids);
  }
  const messages = bot.chats
    .filter(
      (chat) =>
        chat.kind !== 'system' ||
        bot.tasks.some(
          (task) =>
            task.id === chat.taskId && ['failed', 'cancelled', 'interrupted'].includes(task.status),
        ),
    )
    .flatMap((chat) => {
      if (chat.kind !== 'artifact' || !chat.taskId || !chat.artifactIds?.length) return [chat];
      const owned = replyFiles.get(chat.taskId);
      if (!owned) return [chat];
      const artifactIds = chat.artifactIds.filter((id) => !owned.has(id));
      return artifactIds.length ? [{ ...chat, artifactIds }] : [];
    });
  for (const task of bot.tasks) {
    const partial = task.partialReply;
    if (
      task.status !== 'running' ||
      bot.paused ||
      !partial?.text ||
      messages.some((chat) => chat.id === partial.id)
    )
      continue;
    const parts = splitReplyParts(partial.text, { streaming: true });
    for (const [index, content] of parts.entries()) {
      const id = replyPartId(partial.id, index);
      if (!content || messages.some((chat) => chat.id === id)) continue;
      messages.push({
        id,
        taskId: task.id,
        time: task.startedAt || task.createdAt,
        kind: 'assistant',
        content,
        streamState: index === parts.length - 1 ? partial.state : 'complete',
      });
    }
  }
  const waiting = new Set(waitingTaskIds(bot));
  const flow = orderQueuedPrompts(messages, bot.tasks).filter(
    (chat) => !(chat.kind === 'user' && chat.taskId && waiting.has(chat.taskId)),
  );
  return sendsQueue(bot)
    ? flow
    : [...flow, ...pending.filter((message) => !messageConfirmed(bot.chats, message))];
}
