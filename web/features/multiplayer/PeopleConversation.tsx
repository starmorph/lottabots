import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from '@assistant-ui/react';
import type { ThreadMessageLike } from '@assistant-ui/react';
import type { CSSProperties } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type {
  PeopleConversationBot,
  PeopleConversationMessage,
} from '../../../shared/contracts/people-conversations.ts';
import { defaultAvatar } from '../../../shared/contracts/avatar.ts';
import { visibleChatId, watchChatViewport } from '../../lib/chat-viewport';
import { ChatComposer } from '../../components/chat-composer';
import { PALETTE, avatarInk } from '../../components/avatar-parts';
import { PersonAvatar } from '../../components/person-avatar';
import { Avatar, Icon, Modal } from '../../components/ui';
import { LoadingLabel } from '../../components/loading';
import { accessLost } from './queries';
import {
  useConversationAction,
  useMarkConversationRead,
  usePeopleConversation,
  usePeopleConversationCandidates,
} from './people-queries';
import {
  MENTION_HREF,
  activeMention,
  insertMention,
  mentionMarkdown,
  mentionMatches,
  mentionedBotId,
  type ActiveMention,
  type MentionBot,
} from './mentions';
import { useRequestIdentity } from './use-request-identity';
import { typingLabel } from './presentation';
import { useTypingSignal } from './use-typing-signal';
import './people-conversation.css';

type Menu = { active: ActiveMention; index: number };

export function PeopleConversation({
  id,
  viewerId,
  onBack,
  onBotProfile,
  executionEnabled = true,
}: {
  id: string;
  viewerId: string | undefined;
  onBack: () => void;
  onBotProfile?: (botId: string) => void;
  executionEnabled?: boolean;
}) {
  const query = usePeopleConversation(id),
    action = useConversationAction(id),
    markRead = useMarkConversationRead(id),
    identities = useRequestIdentity();
  const [adding, setAdding] = useState(false),
    [menu, setMenu] = useState<Menu | null>(null),
    [notice, setNotice] = useState('');
  const candidates = usePeopleConversationCandidates(id, adding);
  const input = useRef<HTMLTextAreaElement>(null);
  const conversation = query.error ? undefined : query.data;
  const bots = conversation?.bots ?? [];
  const askable: MentionBot[] = bots
    .filter((item) => item.canAsk)
    .map((item) => ({ id: item.bot.id, name: item.bot.name }));
  const askableRef = useRef(askable);
  askableRef.current = askable;
  const chosenBot = useRef<MentionBot | null>(null);
  const menuRef = useRef(menu);
  menuRef.current = menu;

  const viewport = useRef<HTMLDivElement>(null);
  const readTarget =
    conversation?.unread && conversation.canSend && !adding ? conversation.readTargetId : undefined;
  const { mutate: markAsRead } = markRead;
  const acknowledged = useRef<string | undefined>(undefined);
  useEffect(() => {
    const root = viewport.current;
    if (!root || !readTarget || acknowledged.current === readTarget) return;
    const saved = new Set([readTarget]);
    return watchChatViewport(root, () => {
      if (acknowledged.current === readTarget || !visibleChatId(root, saved)) return;
      acknowledged.current = readTarget;
      markAsRead(readTarget, {
        onError: () => {
          if (acknowledged.current === readTarget) acknowledged.current = undefined;
        },
      });
    });
  }, [readTarget, markAsRead, query.dataUpdatedAt]);

  const runtime = useExternalStoreRuntime<PeopleConversationMessage>({
    messages: conversation?.messages ?? [],
    convertMessage: (message): ThreadMessageLike => ({
      id: message.id,
      role: message.kind === 'person' && message.author?.id === viewerId ? 'user' : 'assistant',
      createdAt: new Date(message.createdAt),
      content: [{ type: 'text', text: message.content }],
    }),
    isDisabled: !conversation?.canSend,
    isRunning: false,
    isSendDisabled: action.isPending || !conversation?.canSend,
    onNew: async (message) => {
      const content = message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
        .trim();
      if (!content) return;
      const chosen = chosenBot.current;
      const botId = mentionedBotId(content, chosen);
      setNotice('');
      if (botId && !executionEnabled) {
        setNotice('Bots are paused right now. Remove the mention to send this to people only.');
        runtime.thread.composer.setText(content);
        return;
      }
      if (botId && !askable.some((bot) => bot.id === botId && bot.name === chosen?.name)) {
        setNotice('This bot is no longer available. Check the mention before sending.');
        runtime.thread.composer.setText(content);
        return;
      }
      const body = { content, ...(botId ? { botId } : {}) };
      try {
        await action.mutateAsync({
          action: 'messages',
          body: { ...body, requestId: identities.get('message', body) },
        });
        identities.clear('message');
        if (chosenBot.current === chosen) chosenBot.current = null;
      } catch (error) {
        setNotice(
          error instanceof Error ? error.message : 'Send could not be confirmed. Try again.',
        );
        if (!runtime.thread.composer.getState().text) runtime.thread.composer.setText(content);
      }
    },
  });

  const choose = useCallback(
    (bot: MentionBot) => {
      const element = input.current,
        current = menuRef.current;
      if (!element || !current) return;
      const next = insertMention(
        element.value,
        element.selectionStart ?? element.value.length,
        current.active,
        bot,
      );
      runtime.thread.composer.setText(next.text);
      chosenBot.current = bot;
      setMenu(null);
      requestAnimationFrame(() => {
        element.focus();
        element.setSelectionRange(next.caret, next.caret);
      });
    },
    [runtime],
  );
  const address = (bot: MentionBot) => {
    const text = runtime.thread.composer.getState().text,
      token = `@${bot.name}`;
    if (!mentionedBotId(text, bot)) runtime.thread.composer.setText(`${token} ${text}`);
    chosenBot.current = bot;
    requestAnimationFrame(() => {
      const element = input.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(element.value.length, element.value.length);
    });
  };

  const canSend = conversation?.canSend === true;
  useTypingSignal(runtime, id, canSend);
  const typing = conversation?.typing?.filter((person) => person.id !== viewerId) ?? [];
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    const update = () => {
      const active = activeMention(element.value, element.selectionStart ?? element.value.length);
      const matches = active ? mentionMatches(askableRef.current, active.query) : [];
      setMenu((previous) =>
        active && matches.length
          ? { active, index: Math.min(previous?.index ?? 0, matches.length - 1) }
          : null,
      );
    };
    const keydown = (event: KeyboardEvent) => {
      const current = menuRef.current;
      if (!current || event.isComposing) return;
      const matches = mentionMatches(askableRef.current, current.active.query);
      if (!matches.length) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setMenu({ ...current, index: (current.index + step + matches.length) % matches.length });
      } else if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        choose(matches[current.index] ?? matches[0]);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMenu(null);
      }
    };
    // Native listeners run before React's change handler. Updating state here
    // synchronously would re-render the controlled input with stale text.
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    const caret = (event: KeyboardEvent) => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) later();
    };
    const edited = () => {
      const text = element.value;
      if (!mentionedBotId(text, chosenBot.current)) chosenBot.current = null;
      later();
    };
    element.addEventListener('input', edited);
    element.addEventListener('click', later);
    element.addEventListener('keyup', caret);
    element.addEventListener('keydown', keydown, true);
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('input', edited);
      element.removeEventListener('click', later);
      element.removeEventListener('keyup', caret);
      element.removeEventListener('keydown', keydown, true);
    };
  }, [canSend, choose]);

  if (query.isPending)
    return (
      <p role="status">
        <LoadingLabel>Opening conversation…</LoadingLabel>
      </p>
    );
  if (query.error || accessLost(action.error) || !conversation)
    return (
      <div role="alert" className="multiplayer-empty">
        <h2>
          {accessLost(query.error) || accessLost(action.error)
            ? 'This conversation isn’t available'
            : 'Couldn’t load this conversation'}
        </h2>
        <p>
          {accessLost(query.error) || accessLost(action.error)
            ? 'You may no longer be in this conversation or company.'
            : query.error?.message}
        </p>
        <button className="button" onClick={onBack}>
          Back to people
        </button>
        <button
          className="button"
          onClick={() =>
            void query.refetch().then((result) => {
              if (!result.error) action.reset();
            })
          }
        >
          Try again
        </button>
      </div>
    );

  const others = conversation.members.filter((member) => member.id !== viewerId);
  const viewerColor = PALETTE[defaultAvatar(viewerId ?? 'viewer').color];
  const matches = menu ? mentionMatches(askable, menu.active.query) : [];
  const botFor = (botId: string) => bots.find((item) => item.bot.id === botId);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root
        className="conversation-panel has-messages shared-chat people-chat"
        style={
          {
            '--conversation-accent': viewerColor,
            '--on-avatar': avatarInk(defaultAvatar(viewerId ?? 'viewer').color),
          } as CSSProperties
        }
      >
        <header className="bot-heading shared-chat-heading people-chat-heading">
          <button
            className="icon-button"
            onClick={onBack}
            aria-label="Back to people"
            title="People"
          >
            <Icon name="back" />
          </button>
          <div className="people-chat-identity">
            <span className="people-chat-faces people-header-faces">
              {others.slice(0, 3).map((person) => (
                <PersonAvatar key={person.id} person={person} />
              ))}
              {bots.map((item) => (
                <BotFace
                  key={item.bot.id}
                  item={item}
                  onAddress={() => address({ id: item.bot.id, name: item.bot.name })}
                />
              ))}
            </span>
            <div>
              <h1>{conversation.title}</h1>
              <p>
                {[
                  conversation.kind === 'direct'
                    ? 'Direct message'
                    : `${conversation.members.length} people`,
                  bots.map((item) => item.bot.name).join(', '),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
          </div>
          {conversation.canSend && bots.length < 4 && (
            <button
              type="button"
              className="people-bot-chip people-add-bot"
              onClick={() => setAdding(true)}
            >
              <Icon name="plus" size={14} />
              <span className="people-bot-chip-name">Add bot</span>
            </button>
          )}
        </header>
        <ThreadPrimitive.Viewport ref={viewport} className="chat-log" autoScroll>
          <div className="transcript" role="log" aria-label="Conversation messages">
            {conversation.messages.length === 0 && (
              <div className="people-chat-empty">
                <span className={`people-chat-faces faces-${Math.min(others.length, 3)}`}>
                  {others.slice(0, 3).map((person) => (
                    <PersonAvatar key={person.id} person={person} />
                  ))}
                </span>
                <h2>Say hi to {conversation.title}</h2>
                <p>Add a bot to bring it in, then @mention it to get an answer.</p>
              </div>
            )}
            {conversation.messages.map((message) => (
              <ConversationMessage
                key={message.id}
                message={message}
                viewerId={viewerId}
                bot={message.bot ? botFor(message.bot.id) : undefined}
                onReply={(bot) => address(bot)}
              />
            ))}
            {bots
              .filter((item) => item.working || item.status === 'pending')
              .map((item) => (
                <p key={item.bot.id} className="people-bot-status" role="status">
                  {item.working ? (
                    <LoadingLabel>{item.bot.name} is working…</LoadingLabel>
                  ) : (
                    `${item.bot.name}: ${item.note}`
                  )}
                </p>
              ))}
            {typing.length > 0 && (
              <p className="people-typing" role="status">
                <span className="typing-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                {typingLabel(typing)}
              </p>
            )}
          </div>
        </ThreadPrimitive.Viewport>
        <div className="composer-dock">
          <ThreadPrimitive.ScrollToBottom
            className="scroll-to-bottom icon-button"
            aria-label="Jump to latest message"
          >
            <Icon name="down" />
          </ThreadPrimitive.ScrollToBottom>
          {conversation.canSend ? (
            <ChatComposer
              botName={conversation.title}
              busy={action.isPending}
              inputRef={input}
              inputId={`people-${conversation.id}`}
              placeholder={
                bots.length
                  ? `Message ${conversation.title} · type @ to ask a bot`
                  : `Message ${conversation.title}…`
              }
              onUploadFiles={() => setNotice('Files aren’t supported in people conversations yet.')}
              reply={
                menu &&
                matches.length > 0 && (
                  <div className="people-mention-menu" role="listbox" aria-label="Ask a bot">
                    <p>Bots in this conversation</p>
                    {matches.map((bot, index) => {
                      const item = botFor(bot.id);
                      return (
                        <button
                          type="button"
                          role="option"
                          key={bot.id}
                          aria-selected={index === menu.index}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => choose(bot)}
                        >
                          {item && (
                            <Avatar
                              name={item.bot.name}
                              botId={item.bot.id}
                              config={item.bot.avatar}
                              decorative
                            />
                          )}
                          <span className="people-mention-name">{bot.name}</span>
                          <small>
                            {item?.bot.access === 'owner' ? 'Your bot' : item?.bot.owner.label}
                          </small>
                        </button>
                      );
                    })}
                  </div>
                )
              }
              status={
                notice && (
                  <p className="composer-error" role="status">
                    {notice}
                  </p>
                )
              }
            />
          ) : (
            <p className="shared-chat-readonly">This conversation is read-only.</p>
          )}
        </div>
        {adding && (
          <Modal title="Add a bot" onClose={() => setAdding(false)}>
            <div className="people-add-bot-list">
              <p className="multiplayer-help">
                Everyone here must already be able to use the bot. It can read this whole
                conversation, including earlier messages, and its owner can read what it sees. It
                answers when someone @mentions it.
              </p>
              {candidates.isPending ? (
                <p role="status">
                  <LoadingLabel>Finding bots…</LoadingLabel>
                </p>
              ) : candidates.error ? (
                <p role="alert">{candidates.error.message}</p>
              ) : candidates.data?.bots.length ? (
                candidates.data.bots.map((candidate) => (
                  <div className="people-candidate" key={candidate.bot.id}>
                    <Avatar
                      name={candidate.bot.name}
                      botId={candidate.bot.id}
                      config={candidate.bot.avatar}
                      decorative
                    />
                    <span className="people-candidate-copy">
                      <strong>{candidate.bot.name}</strong>
                      <small>{candidate.reason}</small>
                    </span>
                    <button
                      className="button small"
                      disabled={!candidate.eligible || action.isPending}
                      onClick={() =>
                        void action
                          .mutateAsync({ action: 'bots', body: { botId: candidate.bot.id } })
                          .then(() => {
                            setAdding(false);
                            address({ id: candidate.bot.id, name: candidate.bot.name });
                          })
                          .catch(() => undefined)
                      }
                    >
                      Add
                    </button>
                  </div>
                ))
              ) : (
                <p className="multiplayer-help">
                  No bots to add yet. Create one, or ask a coworker to share theirs.
                </p>
              )}
              {bots.map((item) => (
                <div className="people-candidate" key={item.bot.id}>
                  <Avatar
                    name={item.bot.name}
                    botId={item.bot.id}
                    config={item.bot.avatar}
                    decorative
                  />
                  <span className="people-candidate-copy">
                    <strong>{item.bot.name}</strong>
                    <small>In this conversation</small>
                  </span>
                  <span className="people-candidate-actions">
                    {onBotProfile && (
                      <button className="button small" onClick={() => onBotProfile(item.bot.id)}>
                        View
                      </button>
                    )}
                    <button
                      className="button small"
                      disabled={action.isPending}
                      onClick={() =>
                        void action
                          .mutateAsync({
                            action: `bots/${encodeURIComponent(item.bot.id)}/remove`,
                            body: {},
                          })
                          .catch(() => undefined)
                      }
                    >
                      Remove
                    </button>
                  </span>
                </div>
              ))}
              {action.error && (
                <p className="error" role="alert">
                  {action.error.message}
                </p>
              )}
            </div>
          </Modal>
        )}
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

/** Bots sit in the member stack; clicking one starts an @mention. */
function BotFace({ item, onAddress }: { item: PeopleConversationBot; onAddress: () => void }) {
  const label = `Ask ${item.bot.name}${item.note ? `. ${item.note}` : ''}`;
  return (
    <button
      type="button"
      className={`people-bot-face${item.working ? ' working' : ''}`}
      title={item.working ? `${item.bot.name} is working…` : item.note || `Ask ${item.bot.name}`}
      aria-label={label}
      disabled={!item.canAsk}
      onClick={onAddress}
    >
      <Avatar name={item.bot.name} botId={item.bot.id} config={item.bot.avatar} decorative />
    </button>
  );
}

function ConversationMessage({
  message,
  viewerId,
  bot,
  onReply,
}: {
  message: PeopleConversationMessage;
  viewerId: string | undefined;
  bot: PeopleConversationBot | undefined;
  onReply: (bot: MentionBot) => void;
}) {
  if (message.kind === 'system')
    return (
      <p data-chat-id={message.id} className="interaction-divider people-event">
        {message.content}
      </p>
    );
  const mine = message.kind === 'person' && message.author?.id === viewerId;
  const name =
    message.kind === 'bot' ? (message.bot?.name ?? 'Bot') : mine ? 'You' : message.author?.label;
  return (
    <article
      data-chat-id={message.id}
      className={`chat-message ${mine ? 'from-user' : 'from-bot'} ${message.kind === 'bot' ? 'people-bot-reply' : 'people-person'}`}
      aria-label={`${name ?? 'Someone'}${message.to ? ` to ${message.to.name}` : ''}`}
    >
      <header className="shared-chat-author">
        {message.kind === 'bot' && message.bot ? (
          <Avatar
            name={message.bot.name}
            botId={message.bot.id}
            config={message.bot.avatar}
            decorative
          />
        ) : (
          !mine && message.author && <PersonAvatar person={message.author} />
        )}
        <strong>{name}</strong>
        <time dateTime={new Date(message.createdAt).toISOString()}>
          {new Date(message.createdAt).toLocaleTimeString([], {
            hour: 'numeric',
            minute: '2-digit',
          })}
        </time>
      </header>
      <div className="message-content">
        <div className="message-body">
          <div className="message-bubble">
            <div className="markdown">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                skipHtml
                components={{
                  img: ({ alt }) => <span>{alt ? `[Image: ${alt}]` : '[Image]'}</span>,
                  a: ({ href, children }) =>
                    href?.startsWith(MENTION_HREF) ? (
                      <span className="people-mention">{children}</span>
                    ) : href?.startsWith('https://') || href?.startsWith('http://') ? (
                      <a href={href} target="_blank" rel="noopener noreferrer">
                        {children}
                      </a>
                    ) : (
                      <span>{children}</span>
                    ),
                }}
              >
                {mentionMarkdown(message.content, message.to)}
              </ReactMarkdown>
            </div>
          </div>
        </div>
      </div>
      {message.kind === 'bot' && bot?.canAsk && (
        <button
          type="button"
          className="people-reply"
          onClick={() => onReply({ id: bot.bot.id, name: bot.bot.name })}
        >
          <Icon name="reply" size={13} />
          Reply to {bot.bot.name}
        </button>
      )}
    </article>
  );
}
