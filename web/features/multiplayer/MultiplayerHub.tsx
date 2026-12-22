import { SelectField } from '../../components/select-field';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { MoreHorizontal, Search, UsersRound } from 'lucide-react';
import type {
  MultiplayerBot,
  MultiplayerState,
  MultiplayerThreadSummary,
} from '../../../shared/contracts/multiplayer.ts';
import type { Artifact } from '../../lib/api';
import { Avatar, Icon } from '../../components/ui';
import { LoadingLabel } from '../../components/loading';
import { usePrivateSession } from '../../components/private-session';
import { BotModelBadge } from '../../components/bot-model-badge';
import { SharedBotBadge } from './SharedBotBadge';
import { useMultiplayerDirectory, useMultiplayerState, useRefreshMultiplayer } from './queries';
import { accessLabel, hideConversationThreads, needsApproval } from './presentation';
import { parseMultiplayerThread } from './validation';
import { useRequestIdentity } from './use-request-identity';
import { MultiplayerConversation } from './MultiplayerConversation';
import { PeopleDirectory } from './PeopleDirectory';
import { PeopleConversation } from './PeopleConversation';
import { PeopleConversationRows } from './PeopleConversationRows';
import { usePeopleConversations, useStartPeopleConversation } from './people-queries';
import type { MultiplayerView } from './MultiplayerSidebar';
import './multiplayer.css';
import './multiplayer-profile.css';
export function MultiplayerHub({
  view,
  onSelect,
  onBack,
  artifacts,
  ownedBotIds = [],
  executionEnabled = true,
  disabledNotice,
  guideReturn,
}: {
  view: MultiplayerView;
  onSelect: (view: MultiplayerView) => void;
  onBack: () => void;
  artifacts: Artifact[];
  ownedBotIds?: string[];
  executionEnabled?: boolean;
  disabledNotice?: ReactNode;
  guideReturn?: ReactNode;
}) {
  const state = useMultiplayerState(),
    [search, setSearch] = useState(''),
    directory = useMultiplayerDirectory(
      view.kind === 'directory' ? search : '',
      (view.kind === 'directory' || view.kind === 'bot') &&
        state.data?.enabled === true &&
        !!state.data.company,
      view.kind === 'bot' ? view.ownerId : undefined,
    ),
    { scope } = usePrivateSession(),
    refresh = useRefreshMultiplayer(),
    peopleConversations = usePeopleConversations(
      state.data?.enabled === true && !!state.data.company,
    ),
    startConversation = useStartPeopleConversation();
  const action = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) =>
      scope.json<unknown>(path, body),
    onSuccess: async () => {
      scope.assertActive();
      await refresh();
    },
    retry: false,
  });
  const run = async (path: string, body: unknown = {}) => {
    try {
      await action.mutateAsync({ path, body });
    } catch {
      /* Display the mutation error. */
    }
  };
  // A bot thread that belongs to one of your people conversations opens as that
  // conversation. Keep the underlying review open while the owner needs to act.
  const owningConversation =
    view.kind === 'thread' &&
    state.data?.company &&
    !state.error &&
    !peopleConversations.error &&
    !state.data.threads.some((thread) => thread.id === view.id && needsApproval(thread))
      ? peopleConversations.data?.conversations.find((conversation) =>
          conversation.bots.some((bot) => bot.threadId === view.id),
        )
      : undefined;
  useEffect(() => {
    if (owningConversation) onSelect({ kind: 'conversation', id: owningConversation.id });
  }, [owningConversation, onSelect]);
  const current =
    state.error || !state.data
      ? undefined
      : hideConversationThreads(
          state.data,
          peopleConversations.error ? [] : (peopleConversations.data?.conversations ?? []),
        );
  const bot =
    view.kind === 'bot'
      ? [
          ...(current?.ownedBots ?? []),
          ...(current?.joinedBots ?? []),
          ...(current?.threads.map((thread) => thread.bot) ?? []),
          ...(directory.error ? [] : (directory.data?.bots ?? [])),
        ].find((item) => item.id === view.id)
      : undefined;
  // Direct chat has its own membership-checked endpoint. A slow sidebar
  // request must not block opening a conversation or interrupt a reply.
  const directChat =
    view.kind === 'conversation' && (state.isPending || !!state.error || !!current?.company);
  const back =
    view.kind === 'people' && view.personId
      ? { label: 'Back to people', go: () => onSelect({ kind: 'people' }) }
      : view.kind === 'bot' && view.ownerId
        ? {
            label: 'Back to people',
            go: () => onSelect({ kind: 'people', personId: view.ownerId }),
          }
        : { label: 'Back to your bots', go: onBack };
  return (
    <main className="bot-main multiplayer-main" aria-label="Company collaboration">
      {guideReturn}
      {!executionEnabled && disabledNotice}
      {!directChat &&
        (view.kind !== 'thread' || state.isPending || state.error || !current?.enabled) && (
          <header className="bot-heading multiplayer-heading">
            <button
              className="icon-button"
              onClick={back.go}
              aria-label={back.label}
              title={back.label}
            >
              <Icon name="back" />
            </button>
            <h1>
              {view.kind === 'people'
                ? 'People'
                : view.kind === 'inbox'
                  ? 'Requests'
                  : view.kind === 'bot'
                    ? bot?.access === 'owner'
                      ? 'Conversations'
                      : 'Bot details'
                    : 'Company bots'}
            </h1>
            <span />
          </header>
        )}
      <div
        className={`multiplayer-content${view.kind === 'thread' || view.kind === 'conversation' ? ' multiplayer-chat-content' : ''}`}
      >
        <div
          className={
            view.kind === 'thread' || view.kind === 'conversation'
              ? 'multiplayer-chat-frame'
              : 'main-panel-body'
          }
        >
          {directChat ? (
            <PeopleConversation
              key={view.id}
              id={view.id}
              viewerId={scope.identity.user.id}
              executionEnabled={executionEnabled}
              onBack={() => onSelect({ kind: 'people' })}
              onBotProfile={(id) => onSelect({ kind: 'bot', id })}
            />
          ) : state.isPending ? (
            <p role="status">
              <LoadingLabel>Loading collaboration…</LoadingLabel>
            </p>
          ) : state.error ? (
            <div role="alert">
              <p>{state.error.message}</p>
              <button className="button" onClick={() => void state.refetch()}>
                Reconnect
              </button>
            </div>
          ) : !current?.enabled ? (
            <div className="multiplayer-empty">
              <UsersRound size={28} />
              <h2>Company collaboration</h2>
              <p>{current?.reason || 'Your account is not assigned to a company workspace yet.'}</p>
            </div>
          ) : (
            <>
              {!current.company && (
                <div className="multiplayer-disclosure" role="status">
                  <p>
                    {current.reason ||
                      'Company collaboration is unavailable. You can still read conversations owned by your bots.'}
                  </p>
                </div>
              )}
              {!current.company && view.kind === 'directory' && (
                <section className="bot-profile-page multiplayer-profile">
                  <h2>Conversation archives</h2>
                  <p className="multiplayer-help">Choose a bot to read its guest conversations.</p>
                  <div className="multiplayer-directory">
                    {[
                      ...new Map(
                        [...current.ownedBots, ...current.threads.map((thread) => thread.bot)]
                          .filter((item) => item.access === 'owner')
                          .map((item) => [item.id, item]),
                      ).values(),
                    ].map((item) => (
                      <button
                        key={item.id}
                        className="multiplayer-bot-card"
                        onClick={() => onSelect({ kind: 'bot', id: item.id })}
                      >
                        <BotIdentity bot={item} />
                        <span className="multiplayer-card-action">View conversations →</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {view.kind === 'directory' && current.company && (
                <>
                  <div className="multiplayer-page-intro">
                    <h2>Find a bot to work with</h2>
                    <p>
                      Available in {current.company?.name ?? 'your company'}. Every conversation is
                      visible to the bot’s owner.
                    </p>
                  </div>
                  <label className="multiplayer-search">
                    <Search size={17} />
                    <input
                      aria-label="Search company bots"
                      placeholder="Search bots by name or description"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                    />
                  </label>
                  {directory.isPending ? (
                    <p role="status">
                      <LoadingLabel>Finding bots…</LoadingLabel>
                    </p>
                  ) : directory.error ? (
                    <p role="alert">{directory.error.message}</p>
                  ) : (
                    <div className="multiplayer-directory">
                      {directory.data?.bots.length ? (
                        directory.data.bots.map((item) => (
                          <button
                            className="multiplayer-bot-card"
                            key={item.id}
                            onClick={() => onSelect({ kind: 'bot', id: item.id })}
                          >
                            <BotIdentity bot={item} />
                            <p>{item.description || 'No description yet.'}</p>
                            <span className="multiplayer-card-action">
                              {accessLabel(item)} · View bot →
                            </span>
                          </button>
                        ))
                      ) : (
                        <p className="multiplayer-empty">
                          {search
                            ? 'No company bots match this search.'
                            : 'No company bots are available yet. Restricted bots appear here after you accept an invitation.'}
                        </p>
                      )}
                    </div>
                  )}
                </>
              )}
              {view.kind === 'people' && current.company && (
                <>
                  <PeopleDirectory
                    state={current}
                    personId={view.personId}
                    onSelect={onSelect}
                    conversations={
                      peopleConversations.error ? [] : peopleConversations.data?.conversations
                    }
                    onMessage={async (person, firstMessage) => {
                      const conversation = await startConversation.mutateAsync({
                        memberIds: [person.id],
                        firstMessage,
                      });
                      onSelect({ kind: 'conversation', id: conversation.id });
                    }}
                  />
                  {startConversation.error && (
                    <p role="alert" className="error">
                      {startConversation.error.message}
                    </p>
                  )}
                </>
              )}
              {view.kind === 'inbox' && (
                <div className="multiplayer-inbox">
                  <div className="multiplayer-page-intro">
                    <h2>{current.company ? 'Needs your response' : 'Requests unavailable'}</h2>
                    <p>
                      {current.company
                        ? 'Invitations and new conversation requests that need your acceptance.'
                        : 'Company access is unavailable. Your existing conversations stay with their bots.'}
                    </p>
                  </div>
                  {!!current.invitations.filter((item) => item.status === 'pending').length && (
                    <section className="multiplayer-invitations">
                      <h3>Invitations</h3>
                      {current.invitations
                        .filter((item) => item.status === 'pending')
                        .map((invite) => (
                          <article className="multiplayer-invitation" key={invite.id}>
                            <BotIdentity bot={invite.bot} />
                            <p>
                              {invite.invitedBy.label} invited you ·{' '}
                              {invite.access === 'chat' ? 'Can chat' : 'Requests only'}. Expires{' '}
                              {new Date(invite.expiresAt).toLocaleDateString()}.
                            </p>
                            <div className="multiplayer-actions">
                              <button
                                className="button"
                                disabled={action.isPending}
                                onClick={() =>
                                  void run(
                                    `/api/multiplayer/invitations/${encodeURIComponent(invite.id)}/respond`,
                                    { action: 'decline' },
                                  )
                                }
                              >
                                Decline
                              </button>
                              <button
                                className="button primary"
                                disabled={action.isPending}
                                onClick={() =>
                                  void run(
                                    `/api/multiplayer/invitations/${encodeURIComponent(invite.id)}/respond`,
                                    { action: 'accept' },
                                  )
                                }
                              >
                                Accept invitation
                              </button>
                            </div>
                          </article>
                        ))}
                    </section>
                  )}

                  {current.threads.some(needsApproval) && (
                    <section className="multiplayer-inbox-section">
                      <h3>New conversation requests</h3>
                      <ThreadList
                        threads={current.threads.filter(needsApproval)}
                        onSelect={(id) => onSelect({ kind: 'thread', id })}
                      />
                    </section>
                  )}
                  {!!peopleConversations.data?.conversations.some((item) => item.unread) && (
                    <section className="multiplayer-inbox-section">
                      <h3>Unread conversations</h3>
                      <PeopleConversationRows
                        conversations={peopleConversations.data.conversations.filter(
                          (item) => item.unread,
                        )}
                        viewerId={current.currentUser?.id}
                        selected={view}
                        onSelect={onSelect}
                        limit={20}
                      />
                    </section>
                  )}
                  {current.company &&
                    !peopleConversations.data?.conversations.some((item) => item.unread) &&
                    !current.invitations.some((invite) => invite.status === 'pending') &&
                    !current.threads.some(needsApproval) && (
                      <p className="multiplayer-help">
                        You’re all caught up. No invitations or requests need your response.
                      </p>
                    )}
                  {!current.company && (
                    <button className="button" onClick={() => onSelect({ kind: 'directory' })}>
                      View bots’ conversation archives
                    </button>
                  )}
                </div>
              )}
              {view.kind === 'bot' &&
                (bot?.access === 'owner' ? (
                  <section className="multiplayer-profile bot-profile-page">
                    <p className="multiplayer-help">Shared conversations for {bot.name}.</p>
                    <ThreadList
                      threads={current.threads.filter(
                        (thread) => thread.bot.id === bot.id || thread.sourceBot?.id === bot.id,
                      )}
                      onSelect={(id) => onSelect({ kind: 'thread', id })}
                    />
                  </section>
                ) : bot ? (
                  <BotProfile
                    key={`${bot.id}:${view.compose ?? 'profile'}`}
                    bot={bot}
                    initialCompose={view.compose}
                    executionEnabled={executionEnabled}
                    state={current}
                    artifacts={artifacts}
                    busy={action.isPending}
                    onAction={run}
                    onThread={(id) => onSelect({ kind: 'thread', id })}
                  />
                ) : (
                  <p role="alert">
                    This bot is unavailable or your access has changed. Return to company search to
                    refresh your access.
                  </p>
                ))}
              {view.kind === 'thread' && (
                <MultiplayerConversation
                  key={view.id}
                  id={view.id}
                  executionEnabled={executionEnabled}
                  onThreadChange={(id) => onSelect({ kind: 'thread', id })}
                  onBotProfile={(id) => onSelect({ kind: 'bot', id })}
                  onBack={() => {
                    const thread = current.threads.find((thread) => thread.id === view.id);
                    if (!thread) return onBack();
                    const sourceId = thread.sourceBot?.id;
                    const destination =
                      sourceId &&
                      (ownedBotIds.includes(sourceId) ||
                        current.ownedBots.some(
                          (item) => item.id === sourceId && item.access === 'owner',
                        ))
                        ? sourceId
                        : thread.bot.id;
                    onSelect({ kind: 'bot', id: destination });
                  }}
                />
              )}
            </>
          )}
          {action.error && (
            <p role="alert" className="error">
              {action.error.message}
            </p>
          )}
        </div>
      </div>
    </main>
  );
}
export function BotIdentity({ bot }: { bot: MultiplayerBot }) {
  return (
    <div className="multiplayer-identity">
      <span className="multiplayer-avatar">
        <Avatar name={bot.name} botId={bot.id} config={bot.avatar} decorative />
        <SharedBotBadge bot={bot} />
      </span>
      <span>
        <strong>{bot.name}</strong>
        <small>
          Managed by {bot.owner.label} · {accessLabel(bot)}
        </small>
      </span>
      {bot.modelSelection && <BotModelBadge selection={bot.modelSelection} />}
    </div>
  );
}
export function ThreadList({
  threads,
  onSelect,
}: {
  threads: MultiplayerThreadSummary[];
  onSelect: (id: string) => void;
}) {
  return (
    <div className="multiplayer-threads">
      {threads.length ? (
        [...threads]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((thread) => (
            <button
              className="multiplayer-thread-row"
              key={thread.id}
              onClick={() => onSelect(thread.id)}
            >
              <span className="multiplayer-avatar">
                <Avatar
                  name={thread.bot.name}
                  botId={thread.bot.id}
                  config={thread.bot.avatar}
                  decorative
                />
                <SharedBotBadge bot={thread.bot} />
              </span>
              <span className="multiplayer-thread-copy">
                <strong>{thread.title}</strong>
                <small>
                  {thread.bot.name} · {thread.sourceBot ? `${thread.sourceBot.name} for ` : ''}
                  {thread.requester.label}
                </small>
                <span className="truncate">{thread.lastMessage || 'No messages yet'}</span>
              </span>
            </button>
          ))
      ) : (
        <p className="multiplayer-empty">No shared conversations yet.</p>
      )}
    </div>
  );
}
function BotProfile({
  bot,
  state,
  artifacts,
  busy,
  onAction,
  onThread,
  executionEnabled = true,
  initialCompose,
}: {
  bot: MultiplayerBot;
  state: MultiplayerState;
  artifacts: Artifact[];
  busy: boolean;
  onAction: (path: string, body?: unknown) => Promise<void>;
  onThread: (id: string) => void;
  executionEnabled?: boolean;
  initialCompose?: 'request' | 'chat';
}) {
  const [compose, setCompose] = useState(
      initialCompose === 'chat'
        ? bot.access === 'chat'
        : initialCompose === 'request' && bot.acceptsBotRequests,
    ),
    [mode, setMode] = useState<'chat' | 'request'>(
      initialCompose ?? (bot.access === 'chat' ? 'chat' : 'request'),
    ),
    [source, setSource] = useState(''),
    [prompt, setPrompt] = useState(''),
    [selected, setSelected] = useState<string[]>([]),
    identities = useRequestIdentity(),
    { scope } = usePrivateSession(),
    refresh = useRefreshMultiplayer();
  const create = useMutation({
    mutationFn: async () => {
      const body = {
          prompt,
          artifactIds: selected,
          ...(mode === 'request' ? { sourceBotId: source } : {}),
        },
        requestId = identities.get('create', body);
      return parseMultiplayerThread(
        await scope.json<unknown>(`/api/multiplayer/bots/${encodeURIComponent(bot.id)}/threads`, {
          ...body,
          requestId,
        }),
      );
    },
    onSuccess: async (thread) => {
      scope.assertActive();
      identities.clear('create');
      await refresh();
      onThread(thread.id);
    },
    retry: false,
  });
  const sources = state.ownedBots.filter((item) => item.id !== bot.id),
    threads = state.threads
      .filter((thread) => thread.bot.id === bot.id || thread.sourceBot?.id === bot.id)
      .sort((a, b) => b.updatedAt - a.updatedAt),
    currentChat = threads.find(
      (thread) => thread.bot.id === bot.id && thread.status === 'open' && thread.canSend,
    ),
    activeThreads = threads.filter((thread) =>
      ['draft', 'pending', 'open'].includes(thread.status),
    ),
    pastThreads = threads.filter((thread) =>
      ['closed', 'declined', 'revoked', 'expired'].includes(thread.status),
    );
  const startCompose = (nextMode: 'chat' | 'request') => {
    if (!state.company) return;
    setMode(nextMode);
    setCompose(true);
  };
  return (
    <section className="multiplayer-profile bot-profile-page">
      <header className="bot-profile-header">
        <BotIdentity bot={bot} />
        {state.company && bot.access !== 'owner' && (
          <details className="bot-profile-menu">
            <summary aria-label="Bot options" title="Bot options">
              <MoreHorizontal size={19} />
            </summary>
            <div>
              <button
                className="button small"
                disabled={busy || create.isPending}
                onClick={() =>
                  void onAction(
                    `/api/multiplayer/bots/${encodeURIComponent(bot.id)}/${bot.joined ? 'leave' : 'join'}`,
                  )
                }
              >
                {bot.joined ? 'Leave bot' : 'Add to sidebar'}
              </button>
              {bot.joined && <p>Removes this bot from your sidebar and ends your membership.</p>}
            </div>
          </details>
        )}
      </header>
      {bot.description && <p className="bot-profile-description">{bot.description}</p>}
      <details className="bot-profile-visibility">
        <summary>
          <UsersRound size={15} />
          <span>
            {bot.access === 'owner'
              ? 'You can see every guest conversation.'
              : `${bot.owner.label} can see your conversations with this bot.`}
          </span>
          <span className="bot-profile-visibility-more">Details</span>
        </summary>
        <p>
          {bot.access === 'owner'
            ? 'Guests see only conversations they participate in. Your personal history and other guests’ conversations stay separate.'
            : `Only conversations you participate in are visible to you. ${bot.owner.label} can read every guest conversation and request. Their personal history and other guests’ conversations stay separate.`}
        </p>
      </details>
      {state.company && !compose && (
        <div className="multiplayer-actions bot-profile-primary-actions">
          {bot.access === 'chat' ? (
            <>
              <button
                className="button primary"
                disabled={busy || create.isPending}
                onClick={() => (currentChat ? onThread(currentChat.id) : startCompose('chat'))}
              >
                {currentChat ? 'Continue chat' : 'New conversation'}
              </button>
              {currentChat && (
                <button
                  className="button"
                  disabled={busy || create.isPending}
                  onClick={() => startCompose('chat')}
                >
                  New conversation
                </button>
              )}
            </>
          ) : bot.acceptsBotRequests ? (
            <button
              className="button primary"
              disabled={!sources.length || busy || create.isPending}
              onClick={() => startCompose('request')}
            >
              Ask through my bot
            </button>
          ) : null}
        </div>
      )}
      {state.company && bot.access === 'request' && (
        <p className="multiplayer-help">
          This bot accepts requests through your bots. {bot.owner.label} must approve each request
          before work starts.{!sources.length ? ' Create your own bot first.' : ''}
        </p>
      )}
      {state.company && compose && (
        <form
          className="multiplayer-compose"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              executionEnabled &&
              prompt.trim() &&
              (mode !== 'request' || source) &&
              !create.isPending &&
              !busy
            )
              create.mutate();
          }}
        >
          <h3>{mode === 'request' ? 'Ask through my bot' : 'Start a conversation'}</h3>
          {mode === 'request' && (
            <div className="field">
              <SelectField
                label="Send through"
                value={source}
                disabled={create.isPending || !executionEnabled}
                onChange={setSource}
                options={[
                  { value: '', label: 'Choose your bot' },
                  ...sources.map((item) => ({ value: item.id, label: item.name })),
                ]}
              />
              <small>Your bot’s outgoing collaboration settings must allow this recipient.</small>
            </div>
          )}
          <label className="field">
            {mode === 'request' ? 'Exact request to share' : 'Message'}
            <textarea
              required
              maxLength={8000}
              disabled={create.isPending || !executionEnabled}
              rows={5}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={`How can ${bot.name} help?`}
            />
          </label>
          {!!artifacts.length && (
            <details>
              <summary>Choose files to share · {selected.length} selected</summary>
              <div className="multiplayer-attachment-picker">
                {artifacts.map((file) => (
                  <label className="multiplayer-check" key={file.id}>
                    <input
                      type="checkbox"
                      checked={selected.includes(file.id)}
                      disabled={
                        create.isPending || (!selected.includes(file.id) && selected.length >= 8)
                      }
                      onChange={(event) =>
                        setSelected(
                          event.target.checked
                            ? [...selected, file.id]
                            : selected.filter((id) => id !== file.id),
                        )
                      }
                    />
                    <span>{file.name}</span>
                  </label>
                ))}
              </div>
            </details>
          )}
          <p className="multiplayer-help">
            Only this message and the files you select are shared. {bot.owner.label} can read them.
            {mode === 'request' ? ' The recipient owner must approve before the bot runs.' : ''}
          </p>
          {create.error && (
            <p className="error" role="alert">
              {create.error.message}
            </p>
          )}
          <div className="multiplayer-actions">
            <button
              type="button"
              className="button"
              disabled={create.isPending}
              onClick={() => setCompose(false)}
            >
              Cancel
            </button>
            <button
              className="button primary"
              disabled={
                !executionEnabled ||
                busy ||
                create.isPending ||
                !prompt.trim() ||
                (mode === 'request' && !source)
              }
            >
              {create.isPending ? (
                <LoadingLabel>Sending…</LoadingLabel>
              ) : mode === 'request' ? (
                'Send request'
              ) : (
                'Start conversation'
              )}
            </button>
          </div>
        </form>
      )}
      <section className="bot-profile-conversations">
        <h3>{bot.access === 'owner' ? 'Conversations' : 'Your conversations'}</h3>
        {activeThreads.length ? (
          <ThreadList threads={activeThreads} onSelect={onThread} />
        ) : (
          <p className="multiplayer-help">No ongoing conversations.</p>
        )}
        {pastThreads.length > 0 && (
          <details className="bot-profile-history">
            <summary>Past conversations · {pastThreads.length}</summary>
            <ThreadList threads={pastThreads} onSelect={onThread} />
          </details>
        )}
      </section>
      {state.company &&
        bot.acceptsBotRequests &&
        (bot.access === 'chat' || bot.access === 'owner') && (
          <section className="bot-profile-request">
            <div>
              <h3>Work through one of your bots</h3>
              <p className="multiplayer-help">
                Choose a bot and review exactly what to share. {bot.owner.label} must approve the
                request before work starts.{!sources.length ? ' Create another bot first.' : ''}
              </p>
            </div>
            <button
              className="button"
              disabled={!sources.length || busy || create.isPending}
              onClick={() => startCompose('request')}
            >
              Ask through my bot
            </button>
          </section>
        )}
    </section>
  );
}
