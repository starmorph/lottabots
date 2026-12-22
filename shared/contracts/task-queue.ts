type QueueTask = { id: string; status: string; sendNowAt?: number };
type OrderedChat = { kind: string; taskId?: string; time: number };
type StartedTask = { id: string; startedAt?: number };

/** Waiting tasks in dispatch order: a message sent now runs before earlier queued work. */
export function queuedTasks<T extends QueueTask>(tasks: readonly T[]): T[] {
  return tasks
    .filter((task) => task.status === 'queued')
    .map((task, index) => ({ task, index }))
    .sort((a, b) => (b.task.sendNowAt ?? 0) - (a.task.sendNowAt ?? 0) || a.index - b.index)
    .map(({ task }) => task);
}

/**
 * A message sent while another task runs is stored when it is sent but answered
 * after that task finishes. Place each such prompt where its own turn began, so
 * the earlier reply is not split from its prompt.
 */
export function orderQueuedPrompts<T extends OrderedChat>(
  chats: readonly T[],
  tasks: readonly StartedTask[],
): T[] {
  const started = new Map(tasks.map((task) => [task.id, task.startedAt]));
  const ordered = [...chats];
  for (const chat of chats) {
    const startedAt = chat.kind === 'user' && chat.taskId ? started.get(chat.taskId) : undefined;
    if (startedAt === undefined || startedAt <= chat.time) continue;
    const from = ordered.indexOf(chat);
    ordered.splice(from, 1);
    const offset = ordered
      .slice(from)
      .findIndex((other) => other.taskId === chat.taskId || other.time >= startedAt);
    ordered.splice(offset < 0 ? ordered.length : from + offset, 0, chat);
  }
  return ordered;
}
