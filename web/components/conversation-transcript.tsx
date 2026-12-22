import { memo, type RefObject } from 'react';
import { ThreadPrimitive, MessagePrimitive } from '@assistant-ui/react';
import type { Artifact, Bot, Chat, ReplySnapshot } from '../lib/api';
import { isReply, joinedReply } from '../lib/conversation-messages';
import { Icon } from './ui';
import { ArtifactCard } from './artifact-card';
import { WebhookMessageBody } from './webhook-message';
import { MessageActions } from './message-actions';
import { Markdown, MarkdownArtifacts } from './markdown';
import { groupByTask, inlineArtifactImages, transcriptFiles } from '../lib/markdown-artifacts';
const messageParts = {
  Text: ({ text }: { text: string }) => <Markdown>{text}</Markdown>,
  Empty: () => null,
};
export function quoteAuthor(quote: ReplySnapshot, bot: Bot, bots: Bot[]) {
  return quote.kind === 'user'
    ? 'You'
    : quote.kind === 'handoff-result'
      ? bots.find((b) => b.id === bot.chats.find((c) => c.id === quote.id)?.fromBotId)?.name ||
        'Bot result'
      : bot.name;
}

type Props = {
  bot: Bot;
  bots: Bot[];
  messages: Chat[];
  artifacts: Artifact[];
  divider?: string;
  onReply: (chat: Chat) => void;
  onArtifact: (id: string) => void;
  composerInput: RefObject<HTMLTextAreaElement | null>;
};

// Draft edits should update the composer without walking the history. Only
// persisted replies can be acted on, even when virtual rows share their IDs.
export const ConversationTranscript = memo(function ConversationTranscript({
  bot,
  bots,
  messages,
  artifacts,
  divider,
  onReply,
  onArtifact,
  composerInput,
}: Props) {
  const positions = new Map(messages.map((chat, index) => [chat.id, index]));
  const replies = new Map(bot.chats.filter(isReply).map((chat) => [chat.id, chat]));
  const botById = new Map(bots.map((item) => [item.id, item]));
  const { fileById, filesForMessage } = transcriptFiles(artifacts);
  const parts = groupByTask(messages.filter((chat) => chat.kind === 'assistant'));
  return (
    <ThreadPrimitive.Messages>
      {({ message }) => {
        const kind = message.metadata.custom.kind,
          handoff = kind === 'handoff',
          returned = kind === 'handoff-result',
          activity = kind === 'artifact' || kind === 'system',
          user = message.role === 'user';
        const fromId = message.metadata.custom.fromBotId,
          toId = message.metadata.custom.toBotId;
        const sender = typeof fromId === 'string' ? botById.get(fromId) : undefined;
        const recipient = typeof toId === 'string' ? botById.get(toId) : undefined;
        const source = sender?.name || (fromId ? 'Another bot' : bot.name),
          destination = recipient?.name || (toId ? 'Another bot' : bot.name);
        const index = positions.get(message.id) ?? -1;
        // assistant-ui adds an empty running placeholder; the task activity row owns that state.
        if (index < 0 && message.role === 'assistant') return null;
        const saved = messages[index],
          actionable = replies.get(message.id);
        const actions = actionable ? (
          <MessageActions
            botId={bot.id}
            chat={actionable}
            onReply={(chat) => {
              onReply(chat);
              composerInput.current?.focus();
            }}
          />
        ) : null;
        const joinedBefore = joinedReply(messages[index - 1], messages[index], divider),
          joinedAfter = joinedReply(messages[index], messages[index + 1], divider);
        const ids = saved?.artifactIds ?? [];
        const messageArtifacts = filesForMessage(saved?.taskId, ids);
        const replyParts =
          kind === 'assistant' && saved?.taskId
            ? (parts.get(saved.taskId) ?? [])
            : saved
              ? [saved]
              : [];
        const inlineImages = ids.length
          ? new Set(
              replyParts.flatMap((chat) => [
                ...inlineArtifactImages(chat.content, messageArtifacts),
              ]),
            )
          : undefined;
        const cardIds = inlineImages ? ids.filter((id) => !inlineImages.has(id)) : ids;
        const fileCards = cardIds.map((id) => {
          const a = fileById.get(id);
          return a && <ArtifactCard key={id} artifact={a} onOpen={() => onArtifact(id)} />;
        });
        const body = (
          <MarkdownArtifacts.Provider
            value={messageArtifacts.length ? { artifacts: messageArtifacts, onArtifact } : null}
          >
            {saved?.webhook ? (
              <WebhookMessageBody webhook={saved.webhook} />
            ) : (
              <MessagePrimitive.Parts components={messageParts} />
            )}
          </MarkdownArtifacts.Provider>
        );
        return (
          <MessagePrimitive.Root
            data-chat-id={message.id}
            aria-label={
              saved?.webhook
                ? 'Webhook message'
                : user
                  ? 'Your message'
                  : handoff
                    ? 'Bot handoff'
                    : activity
                      ? 'Task activity'
                      : `${returned ? source : bot.name} reply`
            }
            className={`chat-message ${user ? 'from-user' : 'from-bot'} ${handoff ? 'handoff-message' : ''} ${activity ? 'activity-message' : ''} ${returned ? 'returned-message' : ''} ${joinedBefore ? 'joined-before' : ''} ${joinedAfter ? 'joined-after' : ''} ${message.id === divider ? 'has-new-divider' : ''}`}
          >
            {message.id === divider && (
              <div className="chat-new-divider" role="separator" aria-label="New messages">
                <span>New</span>
              </div>
            )}
            {user && (
              <div className="interaction-divider">
                <time dateTime={message.createdAt?.toISOString()}>
                  {message.createdAt?.toLocaleString(
                    [],
                    message.createdAt.toDateString() === new Date().toDateString()
                      ? { hour: '2-digit', minute: '2-digit' }
                      : {
                          weekday: 'short',
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        },
                  )}
                </time>
              </div>
            )}
            {handoff ? (
              <div className="handoff-content">
                <div className="handoff-caption">
                  <Icon name="arrow" size={16} />
                  <strong>{fromId || toId ? `${source} → ${destination}` : 'Bot handoff'}</strong>
                  <span>Hand-off</span>
                </div>
                <details className="handoff-instructions">
                  <summary>
                    View instructions
                    <Icon name="chevron" size={14} />
                  </summary>
                  <div className="message-bubble">{body}</div>
                </details>
                {cardIds.length > 0 && <div className="message-files">{fileCards}</div>}
              </div>
            ) : activity ? (
              <div className={`activity-content${kind === 'system' ? ' task-update' : ''}`}>
                <div className="activity-caption">
                  <Icon name={kind === 'system' ? 'error' : 'check'} size={15} />
                  <span>
                    {kind === 'system'
                      ? 'Task update'
                      : `${bot.name} saved ${ids.length === 1 ? 'a file' : 'files'}`}
                  </span>
                </div>
                {(kind === 'system' || !ids.length) && <div className="activity-text">{body}</div>}
                {cardIds.length > 0 && <div className="message-files">{fileCards}</div>}
              </div>
            ) : (
              <div className="message-content" tabIndex={actionable ? 0 : undefined}>
                {returned && (
                  <div className="handoff-caption">
                    <Icon name="arrow" size={15} />
                    <strong>{source}</strong>
                    <span>Result for {bot.name}</span>
                  </div>
                )}
                <div className={`message-body${actionable ? ' has-actions' : ''}`}>
                  <div className="message-bubble">
                    {saved?.replyTo && (
                      <blockquote className="quoted-message">
                        <strong>{quoteAuthor(saved.replyTo, bot, bots)}</strong>
                        <span>{saved.replyTo.content}</span>
                      </blockquote>
                    )}
                    {body}
                    {message.metadata.custom.streamState === 'interrupted' && (
                      <p className="partial-reply-note">Reply interrupted</p>
                    )}
                  </div>
                  {actions}
                </div>
                {cardIds.length > 0 && <div className="message-files">{fileCards}</div>}
              </div>
            )}
          </MessagePrimitive.Root>
        );
      }}
    </ThreadPrimitive.Messages>
  );
});
