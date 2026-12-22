import type { AvatarRecipe } from './avatar.ts';
import type { MultiplayerBot, MultiplayerPerson, MultiplayerThreadStatus } from './multiplayer.ts';

/** People conversations belong to company members; bots join only through their own threads. */
export const PEOPLE_CONVERSATION_MAX_MEMBERS = 20;
export const PEOPLE_CONVERSATION_MAX_BOTS = 4;
export const PEOPLE_MESSAGE_MAX_LENGTH = 8000;
export const PEOPLE_CONVERSATION_TITLE_MAX_LENGTH = 100;

export type PeopleConversationKind = 'direct' | 'group';
export type PeopleConversationBotRef = {
  id: string;
  name: string;
  avatar?: AvatarRecipe;
  threadId?: string;
};
export type PeopleConversationSummary = {
  id: string;
  kind: PeopleConversationKind;
  title: string;
  members: MultiplayerPerson[];
  bots: PeopleConversationBotRef[];
  createdAt: number;
  updatedAt: number;
  lastMessage: string;
  lastAuthor: MultiplayerPerson | null;
  unread: boolean;
  canSend: boolean;
  /** Other members typing right now, oldest first. Never includes the viewer. */
  typing?: MultiplayerPerson[];
};
/** `ready` means the bot was added but nobody has asked it anything yet. */
export type PeopleConversationBotStatus = MultiplayerThreadStatus | 'ready' | 'unavailable';
export type PeopleConversationBot = {
  bot: MultiplayerBot;
  threadId?: string;
  status: PeopleConversationBotStatus;
  working: boolean;
  canAsk: boolean;
  note: string;
};
export type PeopleConversationMessage = {
  id: string;
  kind: 'person' | 'bot' | 'system';
  content: string;
  createdAt: number;
  author: MultiplayerPerson | null;
  bot?: { id: string; name: string; avatar?: AvatarRecipe };
  /** A person message that was also delivered to this bot's thread. */
  to?: { id: string; name: string };
};
export type PeopleConversation = Omit<PeopleConversationSummary, 'bots'> & {
  bots: PeopleConversationBot[];
  messages: PeopleConversationMessage[];
  /** Newest persisted conversation row the client can acknowledge. */
  readTargetId?: string;
};
/** Only responses to explicit cursor requests can omit a prefix already present on the client. */
export type PeopleConversationPage = PeopleConversation & { deltaFrom?: string };
export const PEOPLE_HISTORY_LIMIT = 500;
export type PeopleConversationList = { conversations: PeopleConversationSummary[] };
export type PeopleConversationCandidate = {
  bot: MultiplayerBot;
  eligible: boolean;
  reason: string;
};
export type PeopleConversationCandidates = { bots: PeopleConversationCandidate[] };
export type PeopleConversationInput = { requestId: string; memberIds: string[]; title?: string };
export type PeopleMessageInput = { requestId: string; content: string; botId?: string };
export type PeopleConversationBotInput = { botId: string };
export type PeopleTypingInput = { active: boolean };

/** An explicit title wins; otherwise name the conversation after everyone except the viewer. */
export function peopleConversationTitle(
  members: readonly MultiplayerPerson[],
  viewerId: string | undefined,
  title = '',
): string {
  if (title.trim()) return title.trim();
  const others = members.filter((member) => member.id !== viewerId).map((member) => member.label);
  if (!others.length) return 'Just you';
  if (others.length <= 3) return others.join(', ');
  return `${others.slice(0, 2).join(', ')} and ${others.length - 2} others`;
}
