import { useEffect, useState } from 'react';
import { Bot, MessageCircle, Search, SendHorizontal, UsersRound } from 'lucide-react';
import type {
  MultiplayerBot,
  MultiplayerPerson,
  MultiplayerState,
} from '../../../shared/contracts/multiplayer.ts';
import type { PeopleConversationSummary } from '../../../shared/contracts/people-conversations.ts';
import { Avatar } from '../../components/ui';
import { LoadingLabel } from '../../components/loading';
import { SelectField } from '../../components/select-field';
import { BotAccessSettings } from './BotAccessSettings';
import { PersonAvatar } from '../../components/person-avatar';
import { ConversationFaces } from './PeopleConversationRows';
import type { MultiplayerView } from './MultiplayerSidebar';
import { useMultiplayerDirectory, useMultiplayerPeople } from './queries';
import { accessLabel } from './presentation';
import './people.css';

/** The directory endpoint returns at most this many bots, so counts from a full page may be short. */
const DIRECTORY_PAGE = 100;

/** Wait this long after the last keystroke before searching. */
const SEARCH_DELAY_MS = 200;

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

/** Opens (or creates) the direct conversation, optionally sending a first message. */
export type MessagePerson = (person: MultiplayerPerson, firstMessage?: string) => Promise<void>;

export function PeopleDirectory({
  state,
  personId,
  onSelect,
  onMessage,
  conversations = [],
}: {
  state: MultiplayerState;
  personId?: string;
  onSelect: (view: MultiplayerView) => void;
  onMessage?: MessagePerson;
  conversations?: PeopleConversationSummary[];
}) {
  const [search, setSearch] = useState('');
  const query = useDebouncedValue(search.trim(), SEARCH_DELAY_MS);
  const enabled = state.enabled && !!state.company;
  const people = useMultiplayerPeople(query, enabled);
  const directory = useMultiplayerDirectory('', enabled && !personId);
  if (!enabled) return null;
  const coworkers = people.error
    ? []
    : (people.data?.people ?? []).filter((person) => person.id !== state.currentUser?.id);
  const listed = directory.error ? undefined : directory.data?.bots;
  const counts =
    listed && listed.length < DIRECTORY_PAGE
      ? listed.reduce(
          (total, bot) => total.set(bot.owner.id, (total.get(bot.owner.id) ?? 0) + 1),
          new Map<string, number>(),
        )
      : undefined;
  const person = personId ? coworkers.find((item) => item.id === personId) : undefined;
  const status = people.isPending ? (
    <p role="status">
      <LoadingLabel>Finding people…</LoadingLabel>
    </p>
  ) : people.error ? (
    <div role="alert">
      <p>{people.error.message}</p>
      <button className="button" onClick={() => void people.refetch()}>
        Try again
      </button>
    </div>
  ) : undefined;
  if (personId) {
    return (
      <section className="people-directory" aria-label="Company people">
        {status ??
          (person ? (
            <PersonProfile
              key={person.id}
              person={person}
              state={state}
              onSelect={onSelect}
              onMessage={onMessage}
              conversation={conversations.find(
                (item) =>
                  item.kind === 'direct' && item.members.some((member) => member.id === person.id),
              )}
            />
          ) : (
            <p role="status" className="people-note">
              This person is no longer in the directory.
            </p>
          ))}
      </section>
    );
  }
  // True while typing ahead of the debounce or while the new query's results load.
  const searching = search.trim() !== query || people.isPlaceholderData;
  return (
    <section className="people-directory" aria-label="Company people">
      <label className="multiplayer-search people-search">
        <Search size={16} aria-hidden="true" />
        <input
          type="search"
          aria-label="Search people"
          placeholder={`Search people in ${state.company?.name ?? 'your company'}`}
          maxLength={100}
          autoComplete="off"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && search) {
              event.preventDefault();
              setSearch('');
            }
          }}
        />
      </label>
      {status ?? (
        <>
          {!query && conversations.length > 0 && (
            <section className="people-recent" aria-label="Recent conversations">
              <h3>Recent</h3>
              <ul className="people-list">
                {[...conversations]
                  .sort((a, b) => b.updatedAt - a.updatedAt)
                  .slice(0, 5)
                  .map((conversation) => {
                    const author = conversation.lastAuthor;
                    const preview = conversation.lastMessage
                      ? `${author ? `${author.id === state.currentUser?.id ? 'You' : author.label.split(/\s+/u)[0]}: ` : ''}${conversation.lastMessage}`
                      : conversation.kind === 'direct'
                        ? 'Direct message'
                        : 'Group conversation';
                    return (
                      <li key={conversation.id}>
                        <button
                          className="people-row people-recent-row"
                          aria-label={`${conversation.title}${conversation.unread ? ', unread' : ''}`}
                          onClick={() => onSelect({ kind: 'conversation', id: conversation.id })}
                        >
                          <ConversationFaces
                            conversation={conversation}
                            viewerId={state.currentUser?.id}
                          />
                          <span className="people-recent-copy">
                            <span className="people-row-name">{conversation.title}</span>
                            <span className="people-recent-preview">{preview}</span>
                          </span>
                          {conversation.unread && (
                            <span className="people-unread-dot" aria-hidden="true" />
                          )}
                          <time
                            className="people-row-meta"
                            dateTime={new Date(conversation.updatedAt).toISOString()}
                          >
                            {relativeTime(conversation.updatedAt)}
                          </time>
                        </button>
                      </li>
                    );
                  })}
              </ul>
            </section>
          )}
          {coworkers.length ? (
            <ul className="people-list" aria-busy={searching} data-searching={searching}>
              {coworkers.map((item) => {
                const count = counts?.get(item.id) ?? 0;
                return (
                  <li key={item.id} className="people-row-with-action">
                    <button
                      className="people-row"
                      onClick={() => onSelect({ kind: 'people', personId: item.id })}
                    >
                      <PersonAvatar person={item} />
                      <span className="people-row-name">{item.label}</span>
                      {count > 0 && (
                        <span className="people-row-meta">
                          {count} {count === 1 ? 'bot' : 'bots'}
                        </span>
                      )}
                    </button>
                    {onMessage && (
                      <button
                        className="button small people-message"
                        aria-label={`Message ${item.label}`}
                        onClick={() => void onMessage(item).catch(() => undefined)}
                      >
                        <MessageCircle size={14} aria-hidden="true" />
                        <span>Message</span>
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : searching ? null : (
            <div className="multiplayer-empty">
              <UsersRound size={28} aria-hidden="true" />
              <p>
                {query
                  ? 'No coworkers match this name.'
                  : 'No other company members are available yet.'}
              </p>
              {query && (
                <button className="button" onClick={() => setSearch('')}>
                  Clear search
                </button>
              )}
            </div>
          )}
          {coworkers.length >= 199 && (
            <p className="multiplayer-help">Search by name to find more people.</p>
          )}
        </>
      )}
    </section>
  );
}

function relativeTime(at: number, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  return days < 7 ? `${days}d` : new Date(at).toLocaleDateString();
}

function PersonProfile({
  person,
  state,
  onSelect,
  onMessage,
  conversation,
}: {
  person: MultiplayerPerson;
  state: MultiplayerState;
  onSelect: (view: MultiplayerView) => void;
  onMessage?: MessagePerson;
  conversation?: PeopleConversationSummary;
}) {
  const [sharing, setSharing] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const send = async () => {
    if (!onMessage || !draft.trim() || sending) return;
    setSending(true);
    setSendError('');
    try {
      await onMessage(person, draft.trim());
    } catch (error) {
      setSendError(error instanceof Error ? error.message : 'Message could not be sent.');
    } finally {
      setSending(false);
    }
  };
  const [botId, setBotId] = useState('');
  const directory = useMultiplayerDirectory('', true, person.id);
  const bots = directory.error
    ? []
    : (directory.data?.bots ?? []).filter((bot) => bot.owner.id === person.id);
  const loaded = !directory.isPending && !directory.error;
  const ownedBots = state.ownedBots.filter((bot) => bot.access === 'owner');
  const sharedBot = ownedBots.find((bot) => bot.id === botId);
  const closeSharing = () => {
    setSharing(false);
    setBotId('');
  };
  return (
    <>
      <header className="people-profile-heading">
        <PersonAvatar person={person} />
        <h2>{person.label}</h2>
        {loaded && bots.length > 0 && !sharing && (
          <button className="button small" onClick={() => setSharing(true)}>
            Share a bot
          </button>
        )}
        {onMessage && conversation && (
          <button
            className="button small primary"
            onClick={() => void onMessage(person).catch(() => undefined)}
          >
            Open conversation
          </button>
        )}
      </header>
      {onMessage && (
        <form
          className="people-quick-message"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          {conversation?.lastMessage && (
            <p className="people-quick-last">
              {conversation.lastAuthor?.id === person.id ? person.label.split(/\s+/u)[0] : 'You'}:{' '}
              {conversation.lastMessage}
            </p>
          )}
          <div className="people-quick-line">
            <textarea
              aria-label={`Write to ${person.label}`}
              placeholder={`Write to ${person.label}…`}
              rows={1}
              maxLength={8000}
              value={draft}
              disabled={sending}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            <button
              className="button primary people-quick-send"
              aria-label={`Send to ${person.label}`}
              disabled={!draft.trim() || sending}
            >
              <SendHorizontal size={16} aria-hidden="true" />
            </button>
          </div>
          {!conversation && !sendError && (
            <p className="people-quick-hint">Your first message starts the conversation.</p>
          )}
          {sendError && (
            <p className="error" role="alert">
              {sendError}
            </p>
          )}
        </form>
      )}
      {sharing && (
        <section className="people-sharing" aria-label={`Share a bot with ${person.label}`}>
          <div className="people-sharing-heading">
            <h3>Share a bot with {person.label}</h3>
            <button className="button small" onClick={closeSharing}>
              Cancel
            </button>
          </div>
          {ownedBots.length ? (
            <>
              <SelectField
                label="Your bot"
                value={botId}
                onChange={setBotId}
                options={[
                  { value: '', label: 'Choose a bot to share' },
                  ...ownedBots.map((bot) => ({ value: bot.id, label: bot.name })),
                ]}
              />
              {sharedBot && (
                <>
                  <p className="multiplayer-help">
                    {sharedBot.visibility === 'private'
                      ? 'Choose Invited people and save access settings, then send the invitation below.'
                      : 'Review access and send the invitation below.'}
                  </p>
                  <BotAccessSettings
                    key={`${person.id}:${sharedBot.id}`}
                    botId={sharedBot.id}
                    initialPerson={person}
                  />
                </>
              )}
            </>
          ) : (
            <p className="multiplayer-help">
              Create a bot in your workspace first, then come back to share it.
            </p>
          )}
        </section>
      )}
      {directory.isPending ? (
        <p role="status" className="people-note">
          <LoadingLabel>Finding shared bots…</LoadingLabel>
        </p>
      ) : directory.error ? (
        <div role="alert" className="people-note">
          <p>{directory.error.message}</p>
          <button className="button small" onClick={() => void directory.refetch()}>
            Try again
          </button>
        </div>
      ) : bots.length ? (
        <section className="people-bots" aria-label={`${person.label}’s shared bots`}>
          <div className="people-section-heading">
            <h3>
              Bots shared with you <span>{bots.length}</span>
            </h3>
            <p>{person.label} can see conversations with these bots.</p>
          </div>
          <ul className="people-bot-list">
            {bots.map((bot) => (
              <PersonBotRow key={bot.id} bot={bot} person={person} onSelect={onSelect} />
            ))}
          </ul>
        </section>
      ) : (
        !sharing && (
          <div className="people-empty">
            <Bot size={22} aria-hidden="true" />
            <h3>{person.label} hasn’t shared any bots with you</h3>
            <p>Share one of yours so you can work on it together.</p>
            <button className="button primary" onClick={() => setSharing(true)}>
              Share a bot
            </button>
          </div>
        )
      )}
    </>
  );
}

function PersonBotRow({
  bot,
  person,
  onSelect,
}: {
  bot: MultiplayerBot;
  person: MultiplayerPerson;
  onSelect: (view: MultiplayerView) => void;
}) {
  return (
    <li className="people-bot-row">
      <Avatar name={bot.name} botId={bot.id} config={bot.avatar} decorative />
      <div className="people-bot-copy">
        <h4>{bot.name}</h4>
        <p>{bot.description || accessLabel(bot)}</p>
      </div>
      <div className="people-bot-actions">
        <button
          className="button small"
          onClick={() => onSelect({ kind: 'bot', id: bot.id, ownerId: person.id })}
        >
          Open
        </button>
        {bot.acceptsBotRequests && (
          <button
            className="button small"
            onClick={() =>
              onSelect({ kind: 'bot', id: bot.id, ownerId: person.id, compose: 'request' })
            }
          >
            Request help
          </button>
        )}
      </div>
    </li>
  );
}
