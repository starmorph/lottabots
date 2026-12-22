import type {
  MultiplayerBot,
  MultiplayerThread,
  MultiplayerThreadStatus,
} from '../../shared/contracts/multiplayer.ts';
import {
  PEOPLE_MESSAGE_MAX_LENGTH,
  type PeopleConversationBot,
  type PeopleConversationMessage,
} from '../../shared/contracts/people-conversations.ts';

function working(thread: Pick<MultiplayerThread, 'tasks'>): boolean {
  return thread.tasks.some((task) => ['queued', 'dispatching', 'running'].includes(task.status));
}

const BOT_PROMPT_MAX = PEOPLE_MESSAGE_MAX_LENGTH;
const CONTEXT_LINE_MAX = 1200;

/**
 * What a bot receives when it is mentioned: everything said since it last
 * spoke, newest kept first when the thread prompt limit forces a cut, then
 * the question addressed to it.
 */
export function botContextPrompt(
  context: readonly Pick<PeopleConversationMessage, 'kind' | 'content' | 'author' | 'bot'>[],
  askerName: string,
  content: string,
  max = BOT_PROMPT_MAX,
): string {
  const ask = `${askerName}: ${content}`;
  if (!context.length) return ask.slice(0, max);
  const head = 'Conversation since you last replied:\n';
  const tail = `\n\nNow ${askerName} is asking you:\n${ask}`;
  const omitted = '(earlier messages omitted)';
  // Room for the omission marker is reserved so a cut is always visible to the bot.
  let budget = max - head.length - tail.length - omitted.length - 1;
  const lines: string[] = [];
  for (const message of [...context].reverse()) {
    const speaker =
      message.kind === 'bot'
        ? `${message.bot?.name ?? 'Bot'} (bot)`
        : (message.author?.label ?? 'Someone');
    const text = message.content.replace(/\s+/gu, ' ').trim();
    const line = `${speaker}: ${text.length > CONTEXT_LINE_MAX ? `${text.slice(0, CONTEXT_LINE_MAX)}…` : text}`;
    if (line.length + 1 > budget) {
      lines.push(omitted);
      break;
    }
    lines.push(line);
    budget -= line.length + 1;
  }
  if (budget < 0) return ask.slice(0, max);
  return `${head}${lines.reverse().join('\n')}${tail}`.slice(0, max);
}

const TERMINAL: readonly MultiplayerThreadStatus[] = ['closed', 'declined', 'revoked', 'expired'];

/** Project an authorized thread into the DM without exposing execution or file metadata. */
export function projectConversationThread(
  bot: MultiplayerBot,
  threadId: string | undefined,
  thread: MultiplayerThread | undefined,
): { bot: PeopleConversationBot; messages: PeopleConversationMessage[] } {
  const access = bot.access;
  const owner = access === 'owner' ? 'you' : bot.owner.label;
  const base = { bot, ...(threadId ? { threadId } : {}) };
  if (access === 'none')
    return {
      bot: {
        ...base,
        status: 'unavailable',
        working: false,
        canAsk: false,
        note: `You can’t use ${bot.name}.`,
      },
      messages: [],
    };
  if (!thread)
    return {
      bot: {
        ...base,
        status: threadId ? 'unavailable' : 'ready',
        working: false,
        canAsk: true,
        note: access === 'request' ? `${owner} approves each new request to ${bot.name}.` : '',
      },
      messages: [],
    };
  const fresh = TERMINAL.includes(thread.status);
  const botRef = { id: bot.id, name: bot.name, ...(bot.avatar ? { avatar: bot.avatar } : {}) };
  const messages: PeopleConversationMessage[] = [];
  for (const message of thread.messages) {
    if (message.kind === 'bot')
      messages.push({
        id: `bot:${thread.id}:${message.id}`,
        kind: 'bot',
        content: message.content,
        createdAt: message.createdAt,
        author: null,
        bot: botRef,
      });
    // Someone wrote to the bot from its own thread; show it here as theirs.
    else if (message.kind === 'user' && message.author)
      messages.push({
        id: `thread:${thread.id}:${message.id}`,
        kind: 'person',
        content: message.content,
        createdAt: message.createdAt,
        author: message.author,
        to: { id: bot.id, name: bot.name },
      });
  }
  for (const task of thread.tasks)
    if (task.error)
      messages.push({
        id: `task:${thread.id}:${task.id}`,
        kind: 'system',
        content: `${bot.name}: ${task.error}`,
        createdAt: task.finishedAt ?? task.createdAt,
        author: null,
        bot: { id: bot.id, name: bot.name },
      });
  return {
    bot: {
      ...base,
      status: thread.status,
      working: working(thread),
      canAsk: fresh || thread.canSend,
      note:
        thread.status === 'pending'
          ? `Waiting for ${owner} to approve.`
          : fresh
            ? `Asking ${bot.name} again starts a new thread.`
            : !thread.canSend
              ? `Only people with chat access can ask ${bot.name} here.`
              : '',
    },
    messages,
  };
}
