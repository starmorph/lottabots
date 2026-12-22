import type { Store } from '../store.ts';
import type { Chat } from '../../shared/contracts/workspace.ts';
import { webhookMessage } from '../../shared/contracts/webhook-message.ts';

/** Delivery records identify old and new webhook messages without trusting their text. */
export async function webhookMessages(store: Store, botId: string, chats: Chat[]): Promise<Chat[]> {
  const taskIds = chats.flatMap((chat) =>
    chat.kind === 'user' && chat.taskId ? [chat.taskId] : [],
  );
  if (!taskIds.length) return chats;
  const deliveries = await store.query<{ task_id: string }>(
    "SELECT json->>'taskId' AS task_id FROM bot_event_deliveries WHERE bot_id=$1 AND json->>'taskId'=ANY($2::text[])",
    [botId, taskIds],
  );
  const webhookTasks = new Set(deliveries.map((delivery) => delivery.task_id));
  return chats.map((chat) =>
    chat.kind === 'user' && chat.taskId && webhookTasks.has(chat.taskId)
      ? { ...chat, webhook: webhookMessage(chat.content) }
      : chat,
  );
}
