import { ChevronRight } from 'lucide-react';
import type { PeopleConversationSummary } from '../../../shared/contracts/people-conversations.ts';
import { PersonAvatar } from '../../components/person-avatar';
import { Avatar } from '../../components/ui';
import type { MultiplayerView } from './MultiplayerSidebar';
import './people-conversation.css';
import { typingLabel } from './presentation';

export function conversationPreview(conversation: PeopleConversationSummary, viewerId?: string) {
  const typing = conversation.typing?.filter((person) => person.id !== viewerId);
  if (typing?.length) return conversation.kind === 'direct' ? 'typing…' : typingLabel(typing);
  const text = conversation.lastMessage.replace(/[#*`]/gu, '').replace(/\s+/gu, ' ').trim();
  if (!text) return conversation.kind === 'direct' ? 'Direct message' : 'Group conversation';
  const author = conversation.lastAuthor;
  if (!author) return text;
  return `${author.id === viewerId ? 'You' : author.label.split(/\s+/u)[0]}: ${text}`;
}

/**
 * The faces for a conversation row: the other person, plus its first bot when
 * one has joined (matching the conversation header), else up to two people.
 */
export function ConversationFaces({
  conversation,
  viewerId,
  className = '',
}: {
  conversation: PeopleConversationSummary;
  viewerId?: string;
  className?: string;
}) {
  const others = conversation.members.filter((member) => member.id !== viewerId);
  const bot = conversation.bots[0];
  const people = (others.length ? others : conversation.members).slice(0, bot ? 1 : 2);
  if (people.length === 1 && !bot) return <PersonAvatar person={people[0]} />;
  return (
    <span className={`people-chat-faces ${className}`} aria-hidden="true">
      {people.map((person) => (
        <PersonAvatar key={person.id} person={person} />
      ))}
      {bot && (
        <span className="people-initial people-bot-initial" title={bot.name}>
          <Avatar name={bot.name} botId={bot.id} config={bot.avatar} decorative />
        </span>
      )}
    </span>
  );
}

/** Recent people conversations, next to shared bot threads in the sidebar. */
export function PeopleConversationRows({
  conversations,
  viewerId,
  selected,
  onSelect,
  compact = false,
  limit = 5,
  collapse,
}: {
  conversations: PeopleConversationSummary[];
  viewerId?: string;
  selected: MultiplayerView | null;
  onSelect: (view: MultiplayerView) => void;
  compact?: boolean;
  limit?: number;
  /** Sidebar-only: the caption becomes a toggle. The compact rail always shows its faces. */
  collapse?: { closed: boolean; onToggle: () => void };
}) {
  if (!conversations.length) return null;
  const recent = [...conversations].sort((a, b) => b.updatedAt - a.updatedAt);
  const visible = recent.filter(
    (conversation, index) =>
      index < limit || (selected?.kind === 'conversation' && selected.id === conversation.id),
  );
  const closed = !compact && !!collapse?.closed;
  return (
    <nav className="people-conversation-rows" aria-label="Conversations with people">
      {!compact &&
        (collapse ? (
          <button
            type="button"
            className="people-conversation-rows-caption people-conversation-rows-toggle"
            aria-expanded={!closed}
            onClick={collapse.onToggle}
          >
            <ChevronRight size={12} className={closed ? '' : 'section-expanded'} aria-hidden="true" />
            <span>Conversations</span>
            {closed && conversations.some((conversation) => conversation.unread) && (
              <span className="section-unread" role="img" aria-label="Unread messages" />
            )}
          </button>
        ) : (
          <p className="people-conversation-rows-caption">Conversations</p>
        ))}
      {!closed && visible.map((conversation) => {
        const active = selected?.kind === 'conversation' && selected.id === conversation.id;
        return (
          <button
            type="button"
            key={conversation.id}
            className={`people-conversation-row${active ? ' selected' : ''}`}
            aria-current={active ? 'page' : undefined}
            aria-label={`${conversation.title}${conversation.unread ? ', unread' : ''}`}
            title={conversation.title}
            onClick={() => onSelect({ kind: 'conversation', id: conversation.id })}
          >
            <ConversationFaces
              conversation={conversation}
              viewerId={viewerId}
              className="people-face-pair"
            />
            {!compact && (
              <span className="people-conversation-copy">
                <span className="people-conversation-name">
                  <span className="truncate">{conversation.title}</span>
                  {conversation.unread && <span className="people-unread" aria-hidden="true" />}
                </span>
                <span className="people-conversation-preview truncate">
                  {conversationPreview(conversation, viewerId)}
                </span>
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
