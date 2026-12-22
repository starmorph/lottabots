import {
  PEOPLE_HISTORY_LIMIT,
  type PeopleConversation,
} from '../../../shared/contracts/people-conversations.ts';
import { record } from '../../../shared/contracts/validation.ts';
import { parsePeopleConversation } from './people-validation.ts';

export function conversationCursor(previous: PeopleConversation | undefined) {
  if (
    !previous ||
    previous.bots.length ||
    !previous.readTargetId ||
    previous.messages.at(-1)?.id !== previous.readTargetId
  )
    return undefined;
  return previous.readTargetId;
}

export function mergeConversationPage(
  value: unknown,
  id: string,
  previous?: PeopleConversation,
): PeopleConversation {
  const page = parsePeopleConversation(value, id);
  const cursor = record(value).deltaFrom;
  if (cursor === undefined) return page;
  if (
    !previous ||
    previous.id !== id ||
    typeof cursor !== 'string' ||
    conversationCursor(previous) !== cursor ||
    page.bots.length
  )
    throw new Error('Conversation cursor changed');
  const messages = [...previous.messages, ...page.messages];
  if (
    messages.at(-1)?.id !== page.readTargetId ||
    new Set(messages.map((m) => m.id)).size !== messages.length
  )
    throw new Error('Invalid conversation update');
  return { ...page, messages: messages.slice(-PEOPLE_HISTORY_LIMIT) };
}
