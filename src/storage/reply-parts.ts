import type { Store } from '../store.ts';
import type { ChatRecord, TaskRecord } from '../../shared/contracts/entities.ts';
import {
  MAX_REPLY_PARTS,
  replyPartId,
  splitReplyParts,
} from '../../shared/contracts/reply-parts.ts';

type Context = Pick<Store, 'query' | 'chat'>;
/** Call inside the task transaction. Retries retain message identity, reactions and read order. */
export async function persistReplyParts(
  store: Context,
  task: TaskRecord,
  rawText: string,
  options: {
    baseId: string;
    state: 'complete' | 'interrupted';
    artifactIds?: string[];
    allowReplace?: boolean;
  },
): Promise<void> {
  const parts = splitReplyParts(rawText, { streaming: options.state === 'interrupted' });
  const ids = Array.from({ length: MAX_REPLY_PARTS }, (_, index) =>
    replyPartId(options.baseId, index),
  );
  const rows = await store.query<{ id: string; json: ChatRecord }>(
    'SELECT id,json FROM chats WHERE bot_id=$1 AND id=ANY($2::text[])',
    [task.botId, ids],
  );
  const saved = new Map(rows.map((row) => [row.id, row.json]));
  if (ids.slice(parts.length).some((id) => saved.has(id)))
    throw new Error('Saved reply parts cannot be discarded');
  for (const [index, content] of parts.entries()) {
    const id = ids[index],
      previous = saved.get(id);
    if (previous && (previous.taskId !== task.id || previous.kind !== 'assistant'))
      throw new Error('Reply belongs to another task');
    if (previous && previous.content !== content && !options.allowReplace)
      throw new Error('Saved reply text changed');
    const artifactIds = index === parts.length - 1 ? options.artifactIds : undefined;
    if (previous) {
      await store.query('UPDATE chats SET json=$3 WHERE bot_id=$1 AND id=$2', [
        task.botId,
        id,
        {
          ...previous,
          content,
          streamState: options.state,
          ...(artifactIds?.length ? { artifactIds } : {}),
        },
      ]);
    } else {
      await store.chat(task.botId, 'assistant', content, {
        id,
        taskId: task.id,
        streamState: options.state,
        ...(artifactIds?.length ? { artifactIds } : {}),
      });
    }
  }
}
