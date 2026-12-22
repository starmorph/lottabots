import { readUpload } from '../../lib/read-upload';
import { RequestReview } from './RequestReview';
import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from '@assistant-ui/react';
import type { ThreadMessageLike } from '@assistant-ui/react';
import type { CSSProperties } from 'react';
import { ChatComposer } from '../../components/chat-composer';
import { PALETTE, avatarInk } from '../../components/avatar-parts';
import { defaultAvatar } from '../../../shared/contracts/avatar.ts';
import { modelLabel } from '../../../shared/contracts/model-options.ts';
import { SelectField } from '../../components/select-field';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Download, MoreHorizontal, UsersRound } from 'lucide-react';
import type {
  MultiplayerArtifact,
  MultiplayerMessage,
} from '../../../shared/contracts/multiplayer.ts';
import { Avatar, Icon, Modal } from '../../components/ui';
import { LoadingLabel } from '../../components/loading';
import { usePrivateSession } from '../../components/private-session';
import { SharedBotBadge } from './SharedBotBadge';
import {
  accessLost,
  multiplayerKey,
  useMultiplayerPeople,
  useMultiplayerThread,
  useRefreshMultiplayer,
} from './queries';
import { accessLabel, ownerDisclosure, threadIsWorking } from './presentation';
import { parseMultiplayerArtifact, parseMultiplayerThread } from './validation';
import { useRequestIdentity } from './use-request-identity';

export function MultiplayerConversation({
  id,
  onBack,
  onThreadChange,
  onBotProfile,
  executionEnabled = true,
}: {
  id: string;
  onBack: () => void;
  onThreadChange: (id: string) => void;
  onBotProfile?: (id: string) => void;
  executionEnabled?: boolean;
}) {
  const query = useMultiplayerThread(id),
    { scope } = usePrivateSession(),
    client = useQueryClient(),
    refresh = useRefreshMultiplayer(),
    identities = useRequestIdentity();
  const composerInput = useRef<HTMLTextAreaElement>(null),
    draftRevision = useRef(0),
    lastDraftText = useRef(''),
    initializedDraft = useRef<string | null>(null);
  const [sending, setSending] = useState(false),
    [sendNotice, setSendNotice] = useState(''),
    [showDetails, setShowDetails] = useState(false),
    [submittedDraft, setSubmittedDraft] = useState<{
      prompt: string;
      artifactIds: string[];
    } | null>(null);
  const [attachments, setAttachments] = useState<string[]>([]),
    [person, setPerson] = useState(''),
    [showPeople, setShowPeople] = useState(false),
    [fileError, setFileError] = useState(''),
    [fileAccessLost, setFileAccessLost] = useState(false),
    [uploading, setUploading] = useState(false),
    [downloading, setDownloading] = useState(false);
  const thread = query.error ? undefined : query.data,
    people = useMultiplayerPeople('', showPeople && thread?.canManageParticipants === true),
    freshDraft = thread?.status === 'draft' && thread.canApprove && thread.canCancel,
    unconfirmedDraft =
      thread?.status === 'draft' && thread.canApprove && (!thread.canCancel || !!submittedDraft),
    canCompose = !!thread?.canSend || (freshDraft && !submittedDraft);
  const action = useMutation({
    mutationFn: async ({ operation, body }: { operation: string; body: Record<string, unknown> }) =>
      parseMultiplayerThread(
        await scope.json<unknown>(
          `/api/multiplayer/threads/${encodeURIComponent(id)}/${operation}`,
          body,
        ),
      ),
    onSuccess: async (saved) => {
      scope.assertActive();
      client.setQueryData([...multiplayerKey, 'thread', id], saved);
      await refresh();
    },
    retry: false,
  });
  useEffect(() => {
    if (query.data && !query.error && query.data.id !== id) onThreadChange(query.data.id);
  }, [id, query.data, query.error, onThreadChange]);
  async function review(reviewAction: 'send' | 'approve' | 'decline') {
    if (!executionEnabled && reviewAction !== 'decline') return;
    const body =
        reviewAction === 'send'
          ? {
              action: reviewAction,
              prompt: submittedDraft?.prompt ?? thread?.messages[0]?.content ?? '',
              artifactIds: submittedDraft?.artifactIds ?? thread?.messages[0]?.artifactIds ?? [],
            }
          : { action: reviewAction },
      requestId = identities.get('review', body);
    try {
      await action.mutateAsync({ operation: 'review', body: { ...body, requestId } });
      identities.clear('review');
    } catch {
      if (reviewAction === 'send' && (await recoverDraft()) && typeof body.prompt === 'string')
        runtime.thread.composer.setText(body.prompt);
      /* Keep request identity after uncertain delivery. */
    }
  }
  async function send(prompt: string) {
    const submittedAttachments = [...attachments];
    const draft = thread?.status === 'draft';
    const body = draft
      ? { action: 'send', prompt, artifactIds: submittedAttachments }
      : { prompt, artifactIds: submittedAttachments };
    const identityKey = draft ? 'review' : 'message';
    if (draft) setSubmittedDraft({ prompt, artifactIds: submittedAttachments });
    const requestId = identities.get(identityKey, body);
    await action.mutateAsync({
      operation: draft ? 'review' : 'messages',
      body: { ...body, requestId },
    });
    identities.clear(identityKey);
    setAttachments((previous) => previous.filter((id) => !submittedAttachments.includes(id)));
  }
  async function recoverDraft() {
    // Only a fresh authoritative read may unlock content after an uncertain send.
    const result = await query.refetch();
    const saved = result.data;
    if (
      !result.error &&
      saved?.id === id &&
      saved.status === 'draft' &&
      saved.canApprove &&
      saved.canCancel
    ) {
      setSubmittedDraft(null);
      return true;
    }
    return false;
  }
  async function cancel() {
    const body = { requestId: identities.get('cancel', {}) };
    try {
      await action.mutateAsync({ operation: 'cancel', body });
      identities.clear('cancel');
    } catch {
      /* Show error below. */
    }
  }
  async function participant(userId: string, remove = false) {
    try {
      await action.mutateAsync({
        operation: remove ? `participants/${encodeURIComponent(userId)}/remove` : 'participants',
        body: remove ? {} : { userId },
      });
      setPerson('');
    } catch {
      /* Show error below. */
    }
  }
  async function attachFiles(files: File[]) {
    if (!files.length || !canCompose || action.isPending || uploading || sending) return;
    setFileError('');
    if (files.length + attachments.length > 8) {
      setFileError('Attach up to 8 files.');
      return;
    }
    if (files.some((file) => file.size > 4_000_000)) {
      setFileError('Choose files up to 4 MB each.');
      return;
    }
    setUploading(true);
    try {
      for (const file of files) {
        const base64 = await readUpload(file);
        scope.assertActive();
        const body = { name: file.name, mime: file.type || 'application/octet-stream', base64 },
          key = `upload:${file.name}:${file.size}:${file.lastModified}`,
          saved = parseMultiplayerArtifact(
            await scope.json<unknown>(
              `/api/multiplayer/threads/${encodeURIComponent(id)}/artifacts`,
              { ...body, requestId: identities.get(key, body) },
            ),
            id,
          );
        scope.assertActive();
        identities.clear(key);
        setAttachments((previous) => [...new Set([...previous, saved.id])]);
      }
      await query.refetch();
    } catch (error) {
      if (accessLost(error)) setFileAccessLost(true);
      setFileError(error instanceof Error ? error.message : 'Upload failed.');
    } finally {
      setUploading(false);
    }
  }
  async function download(file: MultiplayerArtifact) {
    setDownloading(true);
    setFileError('');
    try {
      const blob = await scope.blob(file.url);
      scope.assertActive();
      const url = URL.createObjectURL(blob),
        anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = file.name;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (accessLost(error)) setFileAccessLost(true);
      setFileError(error instanceof Error ? error.message : 'Could not open file.');
    } finally {
      setDownloading(false);
    }
  }
  const runtime = useExternalStoreRuntime<MultiplayerMessage>({
    messages: thread?.status === 'draft' ? [] : (thread?.messages ?? []),
    convertMessage: sharedMessage,
    isDisabled: !executionEnabled,
    isRunning: !!thread && threadIsWorking(thread),
    isSendDisabled:
      !canCompose ||
      action.isPending ||
      uploading ||
      sending ||
      (!!thread && threadIsWorking(thread)),
    onNew: async (message) => {
      const text = message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      const revision = draftRevision.current;
      setSending(true);
      setSendNotice('');
      try {
        await send(text);
      } catch {
        const editable = thread?.status !== 'draft' || (await recoverDraft());
        setSendNotice(editable ? 'Send could not be confirmed. Your draft is saved.' : '');
        if (editable && draftRevision.current === revision) runtime.thread.composer.setText(text);
      } finally {
        setSending(false);
      }
    },
    onCancel: async () => {
      if (thread?.canCancel && !action.isPending) await cancel();
    },
  });
  useEffect(
    () =>
      runtime.thread.composer.subscribe(() => {
        const text = runtime.thread.composer.getState().text;
        if (text !== lastDraftText.current) {
          lastDraftText.current = text;
          draftRevision.current++;
        }
      }),
    [runtime],
  );
  useEffect(() => {
    if (!freshDraft || !thread || initializedDraft.current === id || submittedDraft) return;
    initializedDraft.current = id;
    runtime.thread.composer.setText(thread.messages[0]?.content ?? '');
    setAttachments(thread.messages[0]?.artifactIds ?? []);
  }, [freshDraft, id, runtime, submittedDraft, thread]);
  if (query.isPending)
    return (
      <p role="status">
        <LoadingLabel>Opening shared conversation…</LoadingLabel>
      </p>
    );
  if (query.error || accessLost(action.error) || fileAccessLost || !thread)
    return (
      <div role="alert" className="multiplayer-empty">
        <h2>
          {accessLost(query.error) || accessLost(action.error) || fileAccessLost
            ? 'This conversation is no longer available'
            : 'Could not load conversation'}
        </h2>
        <p>
          {accessLost(query.error) || accessLost(action.error) || fileAccessLost
            ? 'Your access may have been removed. The conversation contents are hidden.'
            : query.error?.message}
        </p>
        <button className="button" onClick={onBack}>
          Back to conversations
        </button>
        <button
          className="button"
          onClick={() =>
            void query.refetch().then((result) => {
              if (!result.error) {
                action.reset();
                setFileAccessLost(false);
              }
            })
          }
        >
          Try again
        </button>
      </div>
    );
  const busy = action.isPending || uploading || sending,
    working = threadIsWorking(thread),
    participants = [
      thread.requester,
      ...thread.participants.filter((person) => person.id !== thread.requester.id),
    ];
  const messageList = thread.messages.map((message) => (
    <article
      key={message.id}
      className={`chat-message ${message.kind === 'user' ? 'from-user' : 'from-bot'} ${message.kind === 'system' ? 'activity-message' : ''}`}
      aria-label={
        message.author?.label ?? (message.kind === 'bot' ? `${thread.bot.name} reply` : 'Activity')
      }
    >
      <header className="shared-chat-author">
        <strong>
          {message.author?.label ?? (message.kind === 'bot' ? thread.bot.name : 'Activity')}
        </strong>
        <time dateTime={new Date(message.createdAt).toISOString()}>
          {new Date(message.createdAt).toLocaleString()}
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
                  img: ({ alt }) => <span>{alt ? '[Image: ' + alt + ']' : '[Image]'}</span>,
                  a: ({ href, children }) => {
                    const file = thread.artifacts.find((item) => item.url === href);
                    return file ? (
                      <button
                        className="multiplayer-inline-file"
                        onClick={() => void download(file)}
                      >
                        {children}
                      </button>
                    ) : href?.startsWith('https://') || href?.startsWith('http://') ? (
                      <a href={href} target="_blank" rel="noopener noreferrer">
                        {children}
                      </a>
                    ) : (
                      <span>{children}</span>
                    );
                  },
                }}
              >
                {message.content}
              </ReactMarkdown>
            </div>
          </div>
        </div>
      </div>
      {message.artifactIds.length > 0 && (
        <div className="multiplayer-files">
          {message.artifactIds.map((artifactId) => {
            const file = thread.artifacts.find((item) => item.id === artifactId);
            return file ? (
              <button
                key={file.id}
                className="button small"
                disabled={downloading}
                onClick={() => void download(file)}
              >
                <Download size={13} />
                {file.name}
              </button>
            ) : null;
          })}
        </div>
      )}
    </article>
  ));
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root
        className="conversation-panel has-messages shared-chat"
        style={
          {
            '--on-avatar': avatarInk((thread.bot.avatar ?? defaultAvatar(thread.bot.id)).color),
            '--conversation-accent':
              PALETTE[(thread.bot.avatar ?? defaultAvatar(thread.bot.id)).color],
          } as CSSProperties
        }
      >
        <header className="bot-heading shared-chat-heading">
          <button
            className="icon-button"
            onClick={onBack}
            aria-label="Back to bot conversations"
            title="Conversations"
          >
            <Icon name="back" />
          </button>
          <div
            className="shared-chat-identity"
            title={
              thread.bot.modelSelection
                ? `Model: ${modelLabel(thread.bot.modelSelection)}`
                : undefined
            }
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
            <div>
              <h1>{thread.bot.name}</h1>
              <p>
                {thread.bot.access === 'owner'
                  ? 'Owned by you'
                  : `Owned by ${thread.bot.owner.label}`}{' '}
                · {accessLabel(thread.bot)}
              </p>
            </div>
          </div>
          <div className="shared-chat-header-actions">
            <button
              className="icon-button"
              aria-label="Conversation details"
              title="Conversation details"
              onClick={() => setShowDetails(true)}
            >
              <MoreHorizontal size={18} />
            </button>
          </div>
        </header>
        {thread.status !== 'draft' && (
          <div className="shared-chat-disclosure">
            <UsersRound size={17} />
            <p>
              {ownerDisclosure(thread.bot)}{' '}
              {thread.sourceBot && (
                <>
                  Request from {thread.sourceBot.name} for {thread.requester.label}.{' '}
                </>
              )}
              Participants: {participants.map((item) => item.label).join(', ')}.
            </p>
          </div>
        )}
        <ThreadPrimitive.Viewport className="chat-log" autoScroll>
          <div className="transcript" role="log" aria-label="Shared conversation messages">
            {thread.status !== 'draft' && <p className="shared-chat-subject">{thread.title}</p>}
            {thread.status !== 'draft' && messageList}
            <RequestReview
              thread={thread}
              busy={busy}
              unconfirmed={unconfirmedDraft}
              executionEnabled={executionEnabled}
              onReview={review}
              onCancel={cancel}
            />
            {unconfirmedDraft && (
              <details className="shared-delivery-content">
                <summary>Message awaiting confirmation</summary>
                <p>{submittedDraft?.prompt ?? thread.messages[0]?.content}</p>
                {(submittedDraft?.artifactIds ?? thread.messages[0]?.artifactIds ?? []).map(
                  (artifactId) => {
                    const file = thread.artifacts.find((item) => item.id === artifactId);
                    return file ? (
                      <button
                        className="button small"
                        key={file.id}
                        disabled={downloading}
                        onClick={() => void download(file)}
                      >
                        {file.name}
                      </button>
                    ) : null;
                  },
                )}
              </details>
            )}
            {working && (
              <p role="status">
                <LoadingLabel>{thread.bot.name} is working…</LoadingLabel>
              </p>
            )}
            {thread.tasks
              .filter((task) => task.error)
              .map((task) => (
                <p key={task.id} className="error" role="alert">
                  {task.error}
                </p>
              ))}
            {!thread.canSend && thread.status === 'open' && (
              <p className="multiplayer-disclosure">
                This approval covers the request above. Send a new request for additional work.
              </p>
            )}
            {(action.error || fileError) && (
              <p className="error" role="alert">
                {fileError || action.error?.message}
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
          {canCompose && (
            <ChatComposer
              botName={thread.bot.name}
              busy={busy}
              inputRef={composerInput}
              onUploadFiles={(files) => void attachFiles(files)}
              cancelLabel="Stop work and close conversation"
              stopDisabled={busy || !thread.canCancel}
              attachments={
                attachments.length > 0 && (
                  <div className="attachment-row">
                    {attachments.map((artifactId) => (
                      <button
                        type="button"
                        className="attachment"
                        key={artifactId}
                        disabled={busy}
                        aria-label={`Remove ${thread.artifacts.find((item) => item.id === artifactId)?.name ?? 'file'} attachment`}
                        onClick={() =>
                          setAttachments((previous) =>
                            previous.filter((item) => item !== artifactId),
                          )
                        }
                      >
                        <Icon name="file" size={14} />
                        <span>
                          {thread.artifacts.find((item) => item.id === artifactId)?.name ??
                            'Attached file'}
                        </span>
                        <Icon name="close" size={12} />
                      </button>
                    ))}
                  </div>
                )
              }
              status={
                <>
                  {freshDraft && (
                    <p className="shared-prepared-notice">
                      Prepared by {thread.sourceBot?.name ?? 'your bot'} · Visible to{' '}
                      {thread.bot.owner.label} when sent
                    </p>
                  )}
                  {uploading && (
                    <p className="upload-status" role="status">
                      <LoadingLabel>Uploading…</LoadingLabel>
                    </p>
                  )}
                </>
              }
            />
          )}
          {sendNotice && (
            <p className="composer-error" role="status">
              {sendNotice}
            </p>
          )}
          {!canCompose && thread.status !== 'draft' && thread.status !== 'pending' && (
            <p className="shared-chat-readonly">
              {thread.canApprove
                ? 'Review the request above to continue.'
                : 'This conversation is read-only.'}
            </p>
          )}
        </div>
        {showDetails && (
          <Modal title="Conversation details" onClose={() => setShowDetails(false)}>
            <div className="shared-chat-details">
              <h3>{thread.title}</h3>
              <p className="multiplayer-help">
                {thread.bot.name} · Managed by {thread.bot.owner.label}
              </p>
              {onBotProfile && (
                <button className="button" onClick={() => onBotProfile(thread.bot.id)}>
                  View {thread.bot.name} profile
                </button>
              )}
              {thread.artifacts.length > 0 && (
                <details className="multiplayer-thread-files">
                  <summary>Files shared in this conversation · {thread.artifacts.length}</summary>
                  <div className="multiplayer-files">
                    {thread.artifacts.map((file) => (
                      <button
                        key={file.id}
                        className="button small"
                        disabled={downloading}
                        onClick={() => void download(file)}
                      >
                        <Download size={13} />
                        {file.name}
                      </button>
                    ))}
                  </div>
                </details>
              )}
              {thread.canCancel && !submittedDraft && (
                <button className="button" disabled={busy} onClick={() => void cancel()}>
                  {thread.status === 'draft'
                    ? 'Discard draft'
                    : working
                      ? 'Stop work and close conversation'
                      : 'Close conversation'}
                </button>
              )}
              {thread.canManageParticipants && (
                <section className="multiplayer-participants">
                  <button
                    className="button"
                    onClick={() => setShowPeople(!showPeople)}
                    aria-expanded={showPeople}
                  >
                    <UsersRound size={15} />
                    Manage participants
                  </button>
                  {showPeople && (
                    <>
                      <p className="multiplayer-help">
                        Adding a person shares this entire conversation and its files, including
                        earlier messages.
                      </p>
                      {participants
                        .filter(
                          (item) =>
                            item.id !== thread.bot.owner.id && item.id !== thread.requester.id,
                        )
                        .map((item) => (
                          <div className="multiplayer-person-row" key={item.id}>
                            <span>{item.label}</span>
                            <button
                              className="button small"
                              disabled={busy}
                              onClick={() => void participant(item.id, true)}
                            >
                              Remove
                            </button>
                          </div>
                        ))}
                      <SelectField
                        label="Add a company coworker"
                        value={person}
                        disabled={busy}
                        onChange={setPerson}
                        options={[
                          { value: '', label: 'Select a person' },
                          ...(people.error ? [] : (people.data?.people ?? []))
                            .filter(
                              (item) =>
                                item.id !== thread.bot.owner.id &&
                                item.id !== thread.requester.id &&
                                !participants.some((participant) => participant.id === item.id),
                            )
                            .map((item) => ({ value: item.id, label: item.label })),
                        ]}
                      />
                      <button
                        className="button"
                        disabled={busy || !person}
                        onClick={() => void participant(person)}
                      >
                        Share this conversation
                      </button>
                      {people.error && <p role="alert">{people.error.message}</p>}
                    </>
                  )}
                </section>
              )}
            </div>
          </Modal>
        )}
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
function sharedMessage(message: MultiplayerMessage): ThreadMessageLike {
  return {
    id: message.id,
    role: message.kind === 'user' ? 'user' : 'assistant',
    createdAt: new Date(message.createdAt),
    content: [{ type: 'text', text: message.content }],
  };
}
