import { ConversationTranscript, quoteAuthor } from './conversation-transcript';
import { ChatComposer } from './chat-composer';
import { ActionCards } from './action-cards';
import './conversation-files.css';
import { BotSecretCards } from './bot-secret-cards';
import { useChatReadPosition } from '../lib/use-chat-read-position';
import './chat-unread.css';
import { LoadingLabel } from './loading';
import { TaskRecovery } from './task-recovery';
import { conversationMessages, queuedMessages } from '../lib/conversation-messages';
import { QueuedMessages } from './queued-messages';
import type { PendingMessage } from '../lib/conversation-messages';
import { ConversationActivity } from './conversation-activity';
import { activeTask, conversationActivity, taskOutcome } from '../lib/conversation-activity';
import { PrivateImage } from './private-image';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  ThreadPrimitive,
  AuiIf,
} from '@assistant-ui/react';
import type { CSSProperties, ReactNode } from 'react';
import { defaultAvatar } from '../../shared/contracts/avatar.ts';
import { PALETTE, avatarInk } from './avatar-parts';
import type { ThreadMessageLike } from '@assistant-ui/react';
import type { Artifact, Bot, Chat, ReplySnapshot } from '../lib/api';
import { Icon, Avatar } from './ui';
import type { AvatarState } from '../lib/avatar-state.mjs';

const convertMessage = (chat: Chat): ThreadMessageLike => ({
  id: chat.id,
  role: chat.kind === 'user' ? 'user' : 'assistant',
  createdAt: new Date(chat.time),
  content: [{ type: 'text', text: chat.content }],
  status:
    chat.kind === 'assistant'
      ? chat.streamState === 'streaming'
        ? { type: 'running' }
        : chat.streamState === 'interrupted'
          ? { type: 'incomplete', reason: 'cancelled' }
          : { type: 'complete', reason: 'stop' }
      : undefined,
  metadata: {
    custom: {
      kind: chat.kind,
      artifactIds: chat.artifactIds || [],
      fromBotId: chat.fromBotId,
      toBotId: chat.toBotId,
      streamState: chat.streamState,
    },
  },
});
export function Conversation({
  bot,
  bots,
  pendingMessages,
  avatarState,
  avatarEvent,
  avatarInteractive,
  onCustomize,
  artifacts,
  replyTo,
  onReply,
  onClearReply,
  initialDraft,
  onDraft,
  attachments,
  onRemove,
  onSend,
  onArtifact,
  onPreviousAttachments,
  onAttach,
  onUploadFiles,
  uploading,
  onStop,
  onSendNow,
  onCancelQueued,
  busy,
  enabled,
  disabledNotice,
  guide,
  readable = true,
}: {
  readable?: boolean;
  onSendNow: (taskId: string) => Promise<unknown>;
  onCancelQueued: (taskId: string) => Promise<unknown>;
  bot: Bot;
  bots: Bot[];
  pendingMessages: PendingMessage[];
  avatarState: AvatarState;
  avatarEvent?: string;
  avatarInteractive: boolean;
  onCustomize: () => void;
  artifacts: Artifact[];
  replyTo: ReplySnapshot | null;
  onReply: (chat: Chat) => void;
  onClearReply: () => void;
  initialDraft: string;
  onDraft: (text: string) => void;
  attachments: string[];
  onRemove: (id: string) => void;
  onSend: (text: string) => Promise<void>;
  onArtifact: (id: string) => void;
  onPreviousAttachments: () => void;
  onAttach: () => void;
  onUploadFiles: (files: File[]) => void;
  uploading: boolean;
  onStop: (taskId: string) => Promise<unknown>;
  busy: boolean;
  enabled: boolean;
  disabledNotice?: ReactNode;
  guide?: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const [reducedMotion, setReducedMotion] = useState(true);
  useEffect(() => {
    const preference = matchMedia('(prefers-reduced-motion: reduce)'),
      update = () => setReducedMotion(preference.matches);
    update();
    preference.addEventListener('change', update);
    return () => preference.removeEventListener('change', update);
  }, []);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const imageFile = (a: Artifact) =>
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(a.mime);
  const messages = useMemo(
    () => conversationMessages(bot, pendingMessages),
    [bot.chats, bot.tasks, bot.paused, pendingMessages],
  );
  const queued = useMemo(
    () => queuedMessages(bot, pendingMessages),
    [bot.chats, bot.tasks, bot.paused, pendingMessages],
  );
  const readPosition = useChatReadPosition(bot, messages, viewport, readable);
  const accent = PALETTE[(bot.avatar ?? defaultAvatar(bot.id)).color];
  const task = activeTask(bot),
    activity = conversationActivity(bot, bots),
    running = !bot.paused && !!task;
  const [sending, setSending] = useState(false),
    [stop, setStop] = useState<{ taskId: string; label: string } | null>(null),
    [notice, setNotice] = useState('');
  const observedTask = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (task) {
      observedTask.current = task.id;
      setNotice('');
    }
  }, [task?.id]);
  useEffect(() => {
    if (stop && stop.taskId !== task?.id) setStop(null);
  }, [task?.id, stop]);
  const outcome =
    observedTask.current === bot.tasks.at(-1)?.id ? taskOutcome(bot.tasks.at(-1)) : '';
  const stopping = stop?.taskId === task?.id ? stop?.label || '' : '';
  const terminalNotice = outcome && outcome !== 'Reply complete' ? outcome : '';
  // A message sent behind other work shows in the queue, not as the bot's current activity.
  const sendingNext = sending && !queued.some((item) => !item.taskId);
  const announcement =
    notice ||
    (sending
      ? `${bot.name}: sending your message`
      : stopping || activity?.label
        ? `${bot.name}: ${stopping || activity?.label}`
        : outcome);
  async function cancel() {
    if (!task || stop) return;
    setStop({ taskId: task.id, label: 'Stopping…' });
    setNotice('');
    try {
      await onStop(task.id);
      setStop({ taskId: task.id, label: 'Stop requested' });
    } catch {
      setStop(null);
      setNotice('Stop could not be confirmed. Check the task before trying again.');
    }
  }
  const draftRevision = useRef(0),
    lastDraftText = useRef(initialDraft);
  const draftCallback = useRef(onDraft);
  draftCallback.current = onDraft;
  const runtime = useExternalStoreRuntime({
    // The server queues messages sent during a task, so the thread never blocks sending; the composer owns stop.
    messages,
    convertMessage,
    isRunning: false,
    isDisabled: !enabled,
    isSendDisabled: busy || sending || !enabled,
    onNew: async (message) => {
      const revision = draftRevision.current;
      const text = message.content
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      setSending(true);
      setNotice('');
      try {
        await onSend(text);
      } catch {
        setNotice('Send could not be confirmed. Your draft is saved.');
        if (draftRevision.current === revision) runtime.thread.composer.setText(text);
      } finally {
        setSending(false);
      }
    },
    onCancel: cancel,
  });
  useEffect(() => {
    runtime.thread.composer.setText(initialDraft);
    return runtime.thread.composer.subscribe(() => {
      const text = runtime.thread.composer.getState().text;
      if (text !== lastDraftText.current) {
        lastDraftText.current = text;
        draftRevision.current++;
        draftCallback.current(text);
      }
    });
  }, [runtime]);
  useEffect(() => {
    if (runtime.thread.composer.getState().text !== initialDraft)
      runtime.thread.composer.setText(initialDraft);
  }, [initialDraft, runtime]);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root
        className={`conversation-panel ${messages.length ? 'has-messages' : 'is-empty'}`}
        aria-label={`${bot.name} conversation`}
        style={
          {
            '--conversation-accent': accent,
            '--on-avatar': avatarInk((bot.avatar ?? defaultAvatar(bot.id)).color),
          } as CSSProperties
        }
      >
        <ThreadPrimitive.Viewport
          ref={viewport}
          className="chat-log"
          autoScroll={readPosition.autoScroll}
        >
          <div className="transcript">
            {!sending && !activity && !queued.length && (
              <AuiIf condition={(s) => s.thread.isEmpty}>
                <div className="chat-welcome">
                  <button
                    className="avatar-edit-button"
                    aria-label={`Customize ${bot.name} avatar`}
                    onClick={onCustomize}
                  >
                    <Avatar
                      name={bot.name}
                      botId={bot.id}
                      config={bot.avatar}
                      state={avatarState}
                      eventKey={avatarEvent}
                      interactive={avatarInteractive}
                    />
                  </button>
                  <h2>What are we working on today?</h2>
                  <p>
                    Bring a question, a file, or a half-formed idea.
                    <br />
                    You and {bot.name} can take it from here.
                  </p>
                </div>
              </AuiIf>
            )}
            <ConversationTranscript
              bot={bot}
              bots={bots}
              messages={messages}
              artifacts={artifacts}
              onArtifact={onArtifact}
              onReply={onReply}
              composerInput={composerInput}
              divider={readPosition.divider}
            />
            <ConversationActivity
              bot={bot}
              activity={activity}
              sending={sendingNext}
              stopping={stopping}
              notice={notice || terminalNotice}
              announcement={announcement || ''}
            />
            <TaskRecovery bot={bot} enabled={enabled} />
            <QueuedMessages
              botName={bot.name}
              messages={queued}
              onSendNow={onSendNow}
              onCancel={onCancelQueued}
            />
          </div>
        </ThreadPrimitive.Viewport>
        <div className="composer-dock">
          <ThreadPrimitive.ScrollToBottom
            behavior={reducedMotion ? 'instant' : 'smooth'}
            onClick={(event) => {
              if (event.detail === 0) composerInput.current?.focus({ preventScroll: true });
            }}
            className="scroll-to-bottom icon-button"
            aria-label="Jump to latest message"
          >
            <Icon name="down" />
          </ThreadPrimitive.ScrollToBottom>
          {guide}
          <ActionCards key={`actions-${bot.id}`} bot={bot} />
          <BotSecretCards key={bot.id} botId={bot.id} botName={bot.name} />
          <ChatComposer
            botName={bot.name}
            busy={busy}
            onUploadFiles={onUploadFiles}
            onPreviousAttachments={onPreviousAttachments}
            onAttach={onAttach}
            inputRef={composerInput}
            placeholder={
              replyTo ? 'Reply…' : running ? `Queue a message for ${bot.name}…` : undefined
            }
            stopping={stopping}
            stopDisabled={!!stop}
            queue={{ running, onStop: () => void cancel() }}
            reply={
              replyTo && (
                <div className="composer-quote">
                  <Icon name="reply" size={16} />
                  <div>
                    <strong>
                      Replying to{' '}
                      {replyTo.kind === 'user' ? 'your message' : quoteAuthor(replyTo, bot, bots)}
                    </strong>
                    <span>{replyTo.content}</span>
                  </div>
                  <button
                    type="button"
                    className="message-action"
                    aria-label="Dismiss reply"
                    onClick={onClearReply}
                  >
                    <Icon name="close" size={16} />
                  </button>
                </div>
              )
            }
            attachments={
              attachments.length > 0 && (
                <div className="attachment-row">
                  {attachments.map((id) => {
                    const a = artifacts.find((a) => a.id === id);
                    return (
                      <button
                        type="button"
                        key={id}
                        className="attachment"
                        aria-label={`Remove ${a?.name || 'file'} attachment`}
                        onClick={() => onRemove(id)}
                      >
                        {a && imageFile(a) ? (
                          <PrivateImage
                            src={`/api/artifacts/${id}/file`}
                            alt=""
                            className="attachment-thumbnail"
                          />
                        ) : (
                          <Icon name="file" size={14} />
                        )}
                        <span>{a?.name || 'File'}</span>
                        <Icon name="close" size={12} />
                      </button>
                    );
                  })}
                </div>
              )
            }
            status={
              uploading && (
                <p className="upload-status" role="status">
                  <LoadingLabel>Uploading…</LoadingLabel>
                </p>
              )
            }
          />

          {!enabled && !bot.deletingAt && disabledNotice}
        </div>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
