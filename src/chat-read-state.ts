import type { Store } from './store.ts';
import type { BotRecord, ChatRecord } from '../shared/contracts/entities.ts';
// Read positions share the bot's workspace-scoped transaction and chat sequence.
const incomingSql =
  "(json->>'kind' IN ('assistant','artifact','handoff-result') OR (json->>'kind'='handoff' AND json->>'fromBotId' IS NOT NULL))";
export function incomingChat(chat: ChatRecord) {
  return (
    ['assistant', 'artifact', 'handoff-result'].includes(chat.kind) ||
    (chat.kind === 'handoff' && !!chat.fromBotId)
  );
}
export async function noteIncomingChat(
  store: Pick<Store, 'saveBot'>,
  bot: BotRecord,
  chat: ChatRecord,
) {
  if (!incomingChat(chat)) return;
  await store.saveBot({
    ...bot,
    sidebar: { ...bot.sidebar, unread: true, unreadFromId: bot.sidebar?.unreadFromId || chat.id },
  });
}
export async function updateReadPosition(
  store: Pick<Store, 'query'>,
  bot: BotRecord,
  input: Record<string, unknown>,
) {
  const sidebar = { ...bot.sidebar };
  if (input.readThroughId !== undefined) {
    const [row] = await store.query<{ seq: string }>(
      'SELECT seq FROM chats WHERE bot_id=$1 AND id=$2',
      [bot.id, input.readThroughId],
    );
    if (!row) throw new Error('Message not found');
    const seq = BigInt(row.seq),
      previous = BigInt(sidebar.readThroughSeq || 0);
    // Late acknowledgements must never move the cursor backwards.
    sidebar.readThroughSeq = String(seq > previous ? seq : previous);
    const [next] = await store.query<{ id: string }>(
      `SELECT id FROM chats WHERE bot_id=$1 AND seq>$2 AND ${incomingSql} ORDER BY seq LIMIT 1`,
      [bot.id, sidebar.readThroughSeq],
    );
    sidebar.unread = !!next;
    sidebar.unreadFromId = next?.id || null;
  } else if (input.unread === false) {
    const [last] = await store.query<{ seq: string }>(
      'SELECT seq FROM chats WHERE bot_id=$1 ORDER BY seq DESC LIMIT 1',
      [bot.id],
    );
    sidebar.readThroughSeq = String(last?.seq || 0);
    sidebar.unread = false;
    sidebar.unreadFromId = null;
  } else if (input.unread === true) {
    const [last] = await store.query<{ id: string }>(
      `SELECT id FROM chats WHERE bot_id=$1 AND ${incomingSql} ORDER BY seq DESC LIMIT 1`,
      [bot.id],
    );
    sidebar.unread = true;
    sidebar.unreadFromId = sidebar.unreadFromId || last?.id || null;
  }
  return sidebar;
}
