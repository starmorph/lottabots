import { normalizeAvatar } from '../../../shared/contracts/avatar.ts';
import type {
  PeopleConversation,
  PeopleConversationBot,
  PeopleConversationBotRef,
  PeopleConversationCandidates,
  PeopleConversationList,
  PeopleConversationMessage,
  PeopleConversationSummary,
} from '../../../shared/contracts/people-conversations.ts';
import {
  bool,
  choice,
  list,
  number,
  object,
  parseMultiplayerBot,
  parsePerson,
  text,
} from './validation.ts';

const STATUSES = [
  'draft',
  'pending',
  'open',
  'declined',
  'closed',
  'revoked',
  'expired',
  'ready',
  'unavailable',
] as const;

function avatar(value: unknown) {
  return value === undefined ? {} : { avatar: normalizeAvatar(value) };
}
function botRef(value: unknown): PeopleConversationBotRef {
  const v = object(value);
  return {
    id: text(v.id),
    name: text(v.name),
    ...avatar(v.avatar),
    ...(v.threadId === undefined ? {} : { threadId: text(v.threadId) }),
  };
}
function summaryFields(v: Record<string, unknown>): Omit<PeopleConversationSummary, 'bots'> {
  return {
    id: text(v.id),
    kind: choice(v.kind, ['direct', 'group']),
    title: text(v.title),
    members: list(v.members, parsePerson),
    createdAt: number(v.createdAt),
    updatedAt: number(v.updatedAt),
    lastMessage: text(v.lastMessage),
    lastAuthor: v.lastAuthor === null ? null : parsePerson(v.lastAuthor),
    unread: bool(v.unread),
    canSend: bool(v.canSend),
    ...(v.typing === undefined ? {} : { typing: list(v.typing, parsePerson) }),
  };
}
export function parsePeopleConversationSummary(value: unknown): PeopleConversationSummary {
  const v = object(value);
  return { ...summaryFields(v), bots: list(v.bots, botRef) };
}
function conversationBot(value: unknown): PeopleConversationBot {
  const v = object(value);
  return {
    bot: parseMultiplayerBot(v.bot),
    ...(v.threadId === undefined ? {} : { threadId: text(v.threadId) }),
    status: choice(v.status, STATUSES),
    working: bool(v.working),
    canAsk: bool(v.canAsk),
    note: text(v.note),
  };
}
function conversationMessage(value: unknown): PeopleConversationMessage {
  const v = object(value);
  const bot = v.bot === undefined ? undefined : object(v.bot);
  const to = v.to === undefined ? undefined : object(v.to);
  return {
    id: text(v.id),
    kind: choice(v.kind, ['person', 'bot', 'system']),
    content: text(v.content),
    createdAt: number(v.createdAt),
    author: v.author === null ? null : parsePerson(v.author),
    ...(bot ? { bot: { id: text(bot.id), name: text(bot.name), ...avatar(bot.avatar) } } : {}),
    ...(to ? { to: { id: text(to.id), name: text(to.name) } } : {}),
  };
}
export function parsePeopleConversation(value: unknown, expectedId?: string): PeopleConversation {
  const v = object(value);
  if (expectedId !== undefined && v.id !== expectedId)
    throw new Error('Conversation identity changed.');
  return {
    ...summaryFields(v),
    bots: list(v.bots, conversationBot),
    messages: list(v.messages, conversationMessage),
    ...(v.readTargetId === undefined ? {} : { readTargetId: text(v.readTargetId) }),
  };
}
export function parsePeopleConversationList(value: unknown): PeopleConversationList {
  return { conversations: list(object(value).conversations, parsePeopleConversationSummary) };
}
export function parsePeopleConversationCandidates(value: unknown): PeopleConversationCandidates {
  return {
    bots: list(object(value).bots, (item) => {
      const v = object(item);
      return {
        bot: parseMultiplayerBot(v.bot),
        eligible: bool(v.eligible),
        reason: text(v.reason),
      };
    }),
  };
}
