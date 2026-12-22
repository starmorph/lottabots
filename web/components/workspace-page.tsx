import { useInvitations } from './team-invitations';
import { TeamAdmin, TeamSetupButton } from './team-admin';
import { readUpload } from '../lib/read-upload';
import { readGuideSession, saveGuideSession } from '../features/onboarding/guide-session';
import type { GuideSession } from '../features/onboarding/guide-session';
import { activeTask } from '../lib/conversation-activity';
import { PERSONAL_FIRST_PROMPT, type OnboardingAction } from '../features/onboarding/actions';
import {
  MultiplayerSidebar,
  type MultiplayerView,
} from '../features/multiplayer/MultiplayerSidebar';
import { useMultiplayerState } from '../features/multiplayer/queries';
import {
  multiplayerViewFromSearch,
  multiplayerViewSearch,
} from '../features/multiplayer/view-search';
import { usePeopleConversations } from '../features/multiplayer/people-queries';
import { PeopleConversationRows } from '../features/multiplayer/PeopleConversationRows';
import { useCollapsedSections } from '../lib/collapsed-sections';
import { hideConversationThreads } from '../features/multiplayer/presentation';
import { SharedBotRows } from '../features/multiplayer/SharedBotRows';
import { modelLabel } from '../../shared/contracts/model-options.ts';
import { botModelDisplay } from '../lib/bot-model';
import { SharedBotBadge } from '../features/multiplayer/SharedBotBadge';
import { AccountControls } from './account-controls';
import { useBotPrewarm } from '../lib/use-bot-prewarm';
import { useWorkspaceState } from '../lib/use-workspace-state';
import { useNotificationPresence, useNotificationRouting } from '../lib/use-notifications';
import { EmptyWorkspace } from './empty-workspace';
import { BotModel } from './bot-model';
import { ArtifactCard } from './artifact-card';
import { openDrive } from '../lib/ready-drive';
import type { InspectorDrive } from '../../shared/contracts/project-drive';
import { InspectorBotResources } from './inspector-library';
import { InspectorPanel } from './inspector-panel';
import { BotSchedule } from './bot-schedule';
import { RecentActivity } from './recent-activity';
import { LoadingLabel } from './loading';
import { Link, useSearch, useNavigate } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Chat, ReplySnapshot } from '../lib/api';
import { Avatar, Icon, Logo, Modal } from './ui';
import { BotSidebar } from './bot-sidebar';
import { PanelResizeHandle, useWorkspacePanels } from './workspace-panels';
import { PanelLeft, PanelLeftClose } from 'lucide-react';
import { ComputerPreview, DesktopViewer } from './desktop';
import { usePrivateSession, usePrivateApi } from './private-session';
import type { ConnectionSetupTarget } from '../features/connections/contracts';
import { slackSignInFailure, type SlackSignInFailure } from '../../shared/contracts/slack.ts';
import { useAvatarState } from '../lib/use-avatar-state';
import { messageConfirmed } from '../lib/conversation-messages';
import type { PendingMessage } from '../lib/conversation-messages';
import './bot-inspector.css';
import { deferred, deferredDialog } from './deferred';

const OnboardingPanel = deferred(
  'guide',
  async () => (await import('../features/onboarding/OnboardingPanel')).OnboardingPanel,
);
const MultiplayerHub = deferred(
  'collaboration',
  async () => (await import('../features/multiplayer/MultiplayerHub')).MultiplayerHub,
);
const SettingsDialog = deferredDialog(
  'settings',
  async () => (await import('./settings-dialog')).SettingsDialog,
);
const BotDialog = deferredDialog(
  'bot settings',
  async () => (await import('./bot-dialog')).BotDialog,
);
const InspectorDriveFiles = deferred(
  'files',
  async () => (await import('./inspector-drive-files')).InspectorDriveFiles,
);
const ArtifactPreview = deferredDialog(
  'preview',
  async () => (await import('./artifacts')).ArtifactPreview,
);
const Conversation = deferred(
  'conversation',
  async () => (await import('./conversation')).Conversation,
);

const noPending: PendingMessage[] = [];
const noAttachments: string[] = [];

export function WorkspacePage() {
  const api = usePrivateApi(),
    session = usePrivateSession();
  const team = useInvitations();
  const peopleSections = useCollapsedSections(`render-bots-people-sections:${session.scope.key}`);
  const multiplayer = useMultiplayerState({ poll: true }),
    peopleConversations = usePeopleConversations(
      !multiplayer.error && !!multiplayer.data?.enabled && !!multiplayer.data.company,
      { poll: true },
    ),
    [accessBotId, setAccessBotId] = useState<string | null>(null);
  const client = useQueryClient(),
    navigate = useNavigate({ from: '/' }),
    search = useSearch({ from: '/' });
  // The open collaboration view lives in the URL so refresh and Back restore it.
  const collaboration = useMemo(
    () =>
      multiplayerViewFromSearch({
        view: search.view,
        id: search.id,
        person: search.person,
        owner: search.owner,
        compose: search.compose,
      }),
    [search.view, search.id, search.person, search.owner, search.compose],
  );
  const visibleView = collaboration ? MultiplayerHub : Conversation;
  const setCollaboration = (next: MultiplayerView | null) => {
    void navigate({
      search: (previous) => ({ bot: previous.bot, ...multiplayerViewSearch(next) }),
    });
  };
  // Download the visible view alongside the first workspace request.
  useEffect(() => {
    void visibleView.preload();
  }, [visibleView]);
  const { query, view, avatarBot } = useWorkspaceState(search.bot);
  const tasks = useMemo(() => view?.bots.flatMap((b) => b.tasks) || [], [view?.bots]);
  const reaction = useAvatarState(avatarBot, tasks);
  useNotificationRouting(session.scope, async (id) => {
    const refreshed = await query.refetch();
    session.scope.assertActive();
    if (
      refreshed.isSuccess &&
      !refreshed.error &&
      refreshed.data?.bots.some((bot) => bot.id === id)
    ) {
      await navigate({ search: { bot: id } });
    }
  });
  const avatarState = reaction.state;
  const selectedBot = useRef(avatarBot?.id);
  selectedBot.current = avatarBot?.id;
  const [settingsConnections, setSettingsConnections] = useState(false);
  const [guided, setGuided] = useState<GuideSession | null>(() => {
    try {
      return readGuideSession(sessionStorage, session.scope.key);
    } catch {
      return null;
    }
  });
  useEffect(() => {
    try {
      saveGuideSession(sessionStorage, session.scope.key, guided);
    } catch {
      /* Storage is optional. */
    }
  }, [guided, session.scope.key]);
  useEffect(() => {
    if (!query.isSuccess || query.error) return;
    if (
      avatarBot?.templateId === 'onboarding' &&
      !avatarBot.deletingAt &&
      guided?.botId !== avatarBot.id
    ) {
      setGuided({ botId: avatarBot.id, minimized: false, dismissed: false });
      return;
    }
    if (
      guided &&
      !query.data.bots.some(
        (item) => item.id === guided.botId && item.templateId === 'onboarding' && !item.deletingAt,
      )
    )
      setGuided(null);
  }, [
    query.data,
    query.isSuccess,
    query.error,
    avatarBot?.id,
    avatarBot?.templateId,
    avatarBot?.deletingAt,
    guided,
  ]);
  const [message, setMessage] = useState(''),
    [localDialog, setDialog] = useState<
      | 'new'
      | 'settings'
      | 'model'
      | 'diagnostics'
      | 'avatar'
      | 'connections'
      | 'preferences'
      | 'attachments'
      | 'team'
      | null
    >(session.teamSetup ? 'team' : null),
    [artifact, setArtifact] = useState<string | null>(null);
  const setup = session.scope.identity.teamInvitations ? search.setup : undefined;
  const dialog = setup ? 'team' : localDialog;
  const activeDialog = useRef(dialog),
    activeCollaboration = useRef(collaboration);
  activeDialog.current = dialog;
  activeCollaboration.current = collaboration;
  const [connectionsTarget, setConnectionsTarget] = useState<ConnectionSetupTarget | undefined>(
    undefined,
  );
  // A Slack sign-in started from the guide comes back to the guide, not to Connections.
  const [guideReturn, setGuideReturn] = useState<{
    slackFailure: SlackSignInFailure | null;
  } | null>(() => {
    const params = new URLSearchParams(window.location.search),
      slack = params.get('slack');
    return params.get('onboarding') === 'apps' && (slack === 'linked' || slack === 'failed')
      ? {
          slackFailure: slack === 'failed' ? slackSignInFailure(params.get('slack_failure')) : null,
        }
      : null;
  });
  const returnHandled = useRef(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('onboarding') === 'apps') return;
    if (
      ['connected', 'reconnect_required'].includes(params.get('connection') || '') ||
      ['install', 'update'].includes(params.get('setup_action') || '') ||
      ['linked', 'failed'].includes(params.get('slack') || '')
    )
      setDialog('connections');
  }, []);
  useEffect(() => {
    if (!guideReturn || returnHandled.current || !query.isSuccess) return;
    returnHandled.current = true;
    const guide = query.data.bots.find(
      (item) => item.templateId === 'onboarding' && !item.deletingAt,
    );
    if (!guide) {
      setGuideReturn(null);
      setDialog('connections');
      return;
    }
    setGuided({ botId: guide.id, minimized: false, dismissed: false });
    void navigate({ search: { bot: guide.id }, replace: true });
  }, [guideReturn, query.isSuccess, query.data, navigate]);
  const [drafts, setDrafts] = useState<Record<string, string>>({}),
    [files, setFiles] = useState<Record<string, string[]>>({}),
    [tab, setTab] = useState('activity'),
    [computer, setComputer] = useState(false),
    [roster, setRoster] = useState(false),
    [uploading, setUploading] = useState(false);
  useNotificationPresence(
    session.scope,
    collaboration || accessBotId || roster || dialog || computer ? null : (avatarBot?.id ?? null),
  );
  useBotPrewarm(
    avatarBot?.id,
    query.data?.agentPrewarmEnabled === true &&
      !avatarBot?.deletingAt &&
      !roster &&
      !dialog &&
      !computer &&
      !collaboration &&
      !accessBotId,
    api,
  );
  const [filter, setFilter] = useState(''),
    [searchOpen, setSearchOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null),
    panels = useWorkspacePanels(),
    { details, setDetails, docked: dockedDetails } = panels;
  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen, roster]);
  const [replies, setReplies] = useState<Record<string, ReplySnapshot | null>>({}),
    replyVersions = useRef<Record<string, number>>({});
  const selectedId = avatarBot?.id;
  const quote = useCallback(
    (chat: Chat | null) => {
      if (!selectedId) return;
      replyVersions.current[selectedId] = (replyVersions.current[selectedId] || 0) + 1;
      setReplies((prev) => ({
        ...prev,
        [selectedId]: chat
          ? { id: chat.id, kind: chat.kind, content: chat.content.slice(0, 6000) }
          : null,
      }));
    },
    [selectedId],
  );
  const draftVersions = useRef<Record<string, number>>({});
  const [pendingMessages, setPendingMessages] = useState<Record<string, PendingMessage[]>>({});
  useEffect(() => {
    if (!query.data) return;
    setPendingMessages((current) => {
      let changed = false;
      const next: Record<string, PendingMessage[]> = {};
      for (const [id, pending] of Object.entries(current)) {
        const saved = query.data.bots.find((bot) => bot.id === id);
        const remaining = saved
          ? pending.filter((message) => !messageConfirmed(saved.chats, message))
          : [];
        if (remaining.length !== pending.length) changed = true;
        if (remaining.length) next[id] = remaining;
      }
      return changed ? next : current;
    });
  }, [query.data]);
  const requestIds = useRef<Record<string, { fingerprint: string; id: string }>>({});
  const operation = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown; botId?: string }) =>
      api(path, body),
    onSuccess: () => client.invalidateQueries({ queryKey: ['workspace'] }),
    onError: (error, variables) => {
      if (selectedBot.current === variables.botId) setMessage(error.message);
    },
  });
  function mutate(path: string, body: unknown = {}) {
    setMessage('');
    return operation.mutateAsync({ path, body, botId: avatarBot?.id });
  }
  const data = view;
  if (dialog === 'team') {
    const personal = data?.bots.find((bot) => bot.templateId === 'personal' && !bot.deletingAt);
    const prepare =
      !!personal &&
      !personal.chats.length &&
      !personal.tasks.length &&
      !drafts[personal.id] &&
      !files[personal.id]?.length &&
      !replies[personal.id];
    return (
      <TeamAdmin
        team={team}
        starter={
          personal && {
            open: () => {
              if (prepare) {
                draftVersions.current[personal.id] = (draftVersions.current[personal.id] || 0) + 1;
                setDrafts((previous) =>
                  previous[personal.id]
                    ? previous
                    : { ...previous, [personal.id]: PERSONAL_FIRST_PROMPT },
                );
              }
              setDialog(null);
              setArtifact(null);
              setAccessBotId(null);
              select(personal.id);
            },
          }
        }
        tab={setup === 'team' ? 'team' : 'providers'}
        sections={peopleSections}
        setTab={(tab) =>
          void navigate({ search: (previous) => ({ ...previous, setup: tab }), replace: true })
        }
        onClose={() => {
          setDialog(null);
          if (setup)
            void navigate({
              search: (previous) => ({ ...previous, setup: undefined }),
              replace: true,
            });
        }}
      />
    );
  }
  const teamButton = team.data?.owner && (
    <TeamSetupButton
      sections={peopleSections}
      compact={!!data?.bots.length && !panels.leftOpen && !roster}
      onClick={(tab) => {
        setRoster(false);
        setDialog(null);
        void navigate({ search: (previous) => ({ ...previous, setup: tab }) });
      }}
    />
  );

  if (!data)
    return (
      <div className="p-8 flex flex-col gap-6">
        <Logo />
        <h1 className="font-brand text-2xl">
          {query.error ? 'Bot Hub unavailable' : <LoadingLabel>Opening your Bot Hub…</LoadingLabel>}
        </h1>
        {query.error && (
          <>
            <p role="alert">{query.error.message}</p>
            <button className="button w-fit" onClick={() => void query.refetch()}>
              Reconnect
            </button>
          </>
        )}
      </div>
    );
  const disabledNotice = (!data.agentConfigured || data.executionEnabled === false) && (
    <div role="status" className="bot-setup-notice">
      {team.data?.owner && team.data.canManageTasks && !team.data.local ? (
        <>
          <span>Bot replies are off.</span>
          <Link from="/" to="/" search={(previous) => ({ ...previous, setup: 'providers' })}>
            Set up a model provider
          </Link>
        </>
      ) : team.data?.owner && team.data.local ? (
        'Bot replies are off in this local preview. Open your deployed Bot Hub to run tasks.'
      ) : team.data?.owner === false ? (
        'Bot replies are off. Ask your team owner to finish provider setup.'
      ) : (
        'Bot replies are off. Contact the administrator of this installation to enable them.'
      )}
    </div>
  );
  const preferences = dialog === 'preferences' && (
    <SettingsDialog
      accountName={session.scope.identity.user.label}
      onClose={() => setDialog(null)}
      onLogout={session.logout}
      onAuthRequired={session.invalidate}
    />
  );
  const openCollaboration = (view: MultiplayerView) => {
    setRoster(false);
    if (view.kind === 'bot' && data.bots.some((item) => item.id === view.id)) {
      select(view.id);
      return;
    }
    setCollaboration(view);
  };
  const guideBot = data.bots.find(
    (item) => item.id === guided?.botId && item.templateId === 'onboarding' && !item.deletingAt,
  );
  const busyGuideBotIds = data.bots
    .filter((item) => !!activeTask(item) || (pendingMessages[item.id]?.length || 0) > 0)
    .map((item) => item.id);
  const guidePanel =
    guideBot &&
    guided &&
    (guided.dismissed ? (
      avatarBot?.id === guideBot.id &&
      !collaboration && (
        <div className="onboarding-reopen">
          <span>Getting started</span>
          <button
            type="button"
            className="button small"
            onClick={() => setGuided({ ...guided, dismissed: false, minimized: false })}
          >
            Reopen guide
          </button>
        </div>
      )
    ) : (
      <OnboardingPanel
        key={guideBot.id}
        botId={guideBot.id}
        currentBotId={collaboration ? undefined : avatarBot?.id}
        currentDraft={avatarBot ? drafts[avatarBot.id] || '' : ''}
        currentAttachmentNames={
          avatarBot
            ? (files[avatarBot.id] || []).flatMap((id) =>
                data.artifacts.filter((file) => file.id === id).map((file) => file.name),
              )
            : []
        }
        busyBotIds={busyGuideBotIds}
        preparingDisabled={uploading || operation.isPending}
        onAction={onboardingAction}
        minimized={guided.minimized}
        onMinimize={() =>
          setGuided((previous) =>
            previous ? { ...previous, minimized: !previous.minimized } : null,
          )
        }
        onDismiss={() =>
          setGuided((previous) => (previous ? { ...previous, dismissed: true } : null))
        }
        slackFailure={guideReturn?.slackFailure ?? null}
      />
    ));
  const collaborationHub = collaboration && (
    <MultiplayerHub
      disabledNotice={disabledNotice}
      guideReturn={guidePanel && <div className="onboarding-shared-slot">{guidePanel}</div>}
      executionEnabled={data.agentConfigured && data.executionEnabled !== false}
      ownedBotIds={data.bots.map((item) => item.id)}
      view={collaboration}
      onSelect={openCollaboration}
      onBack={() => setCollaboration(null)}
      artifacts={data.artifacts}
    />
  );
  const multiplayerState =
    multiplayer.error || !multiplayer.data
      ? undefined
      : hideConversationThreads(
          multiplayer.data,
          peopleConversations.error ? [] : (peopleConversations.data?.conversations ?? []),
        );
  const conversationList = peopleConversations.error
      ? []
      : (peopleConversations.data?.conversations ?? []),
    peopleUnread = conversationList.filter((item) => item.unread).length;
  const conversationRows = (
    <PeopleConversationRows
      conversations={conversationList}
      viewerId={multiplayerState?.currentUser?.id}
      selected={collaboration}
      onSelect={openCollaboration}
      compact={!panels.leftOpen && !roster}
      collapse={{
        closed: peopleSections.collapsed.has('conversations'),
        onToggle: () => peopleSections.toggle('conversations'),
      }}
    />
  );
  const multiplayerSidebar = (
    <>
      <MultiplayerSidebar
        state={multiplayerState}
        compact={!panels.leftOpen && !roster}
        filter={filter}
        selected={collaboration}
        onSelect={openCollaboration}
        peopleUnread={peopleUnread}
      />
      {conversationRows}
    </>
  );
  if (!data.bots.length)
    return (
      <>
        <EmptyWorkspace
          accountName={session.scope.identity.user.label}
          onCreate={() => setDialog('new')}
          onSettings={() => setDialog('preferences')}
          collaboration={
            <>
              <MultiplayerSidebar
                state={multiplayerState}
                selected={collaboration}
                onSelect={openCollaboration}
                peopleUnread={peopleUnread}
              />
              {conversationRows}
              <nav className="bot-list" aria-label="Bots">
                <SharedBotRows
                  bots={multiplayerState?.joinedBots ?? []}
                  threads={multiplayerState?.threads ?? []}
                  selected={collaboration}
                  onSelect={openCollaboration}
                  filter=""
                />
              </nav>
              {teamButton}
              {!collaboration && disabledNotice}
            </>
          }
        />
        {collaboration && (
          <Modal
            className="multiplayer-empty-modal"
            title="Company collaboration"
            onClose={() => setCollaboration(null)}
          >
            {collaborationHub}
          </Modal>
        )}
        {preferences}
        {dialog === 'new' && <BotDialog onClose={() => setDialog(null)} />}
      </>
    );
  const bot = data.bots.find((b) => b.id === search.bot) || data.bots[0],
    selected = bot.id,
    prompt = drafts[selected] || '',
    attachments = files[selected] || noAttachments;
  function select(id: string) {
    selectedBot.current = id;
    setMessage('');
    setRoster(false);
    setComputer(false);
    void navigate({ search: { bot: id } });
  }
  function editPrompt(value: string) {
    draftVersions.current[selected] = (draftVersions.current[selected] || 0) + 1;
    setDrafts((prev) => ({ ...prev, [selected]: value }));
  }
  async function send(text: string) {
    if (!text.trim()) return;
    const fingerprint = JSON.stringify([text, attachments, replies[selected]?.id]),
      previous = requestIds.current[selected];
    const requestId = previous?.fingerprint === fingerprint ? previous.id : crypto.randomUUID();
    requestIds.current[selected] = { fingerprint, id: requestId };
    const draftVersion = draftVersions.current[selected] || 0,
      replyVersion = replyVersions.current[selected] || 0;
    const pending: PendingMessage = {
      id: `pending:${requestId}`,
      clientRequestId: requestId,
      kind: 'user',
      content: text,
      time: Date.now(),
      artifactIds: [...attachments],
      ...(replies[selected] ? { replyTo: replies[selected] } : {}),
    };
    setPendingMessages((current) => ({
      ...current,
      [selected]: [
        ...(current[selected] || []).filter((message) => message.clientRequestId !== requestId),
        pending,
      ],
    }));
    try {
      const accepted = (await mutate(`/api/bots/${selected}/tasks`, {
        prompt: text,
        artifactIds: attachments,
        requestId,
        replyToId: replies[selected]?.id,
      })) as { id: string };
      setPendingMessages((current) => ({
        ...current,
        [selected]: (current[selected] || []).map((message) =>
          message.clientRequestId === requestId ? { ...message, taskId: accepted.id } : message,
        ),
      }));
    } catch (error) {
      setPendingMessages((current) => ({
        ...current,
        [selected]: (current[selected] || []).filter(
          (message) => message.clientRequestId !== requestId,
        ),
      }));
      if ((draftVersions.current[selected] || 0) === draftVersion)
        setDrafts((prev) => ({ ...prev, [selected]: text }));
      throw error;
    }
    if ((replyVersions.current[selected] || 0) === replyVersion)
      setReplies((prev) => ({ ...prev, [selected]: null }));
    // assistant-ui already cleared the submitted draft; preserve anything typed meanwhile.
    setFiles((prev) => ({
      ...prev,
      [selected]: (prev[selected] || []).filter((id) => !attachments.includes(id)),
    }));
    delete requestIds.current[selected];
  }
  function operate(op: string) {
    const path =
      op === 'capture' ? `/api/desktops/${bot.desktop?.id}/capture` : `/api/bots/${selected}/${op}`;
    return mutate(path);
  }
  function openComputer() {
    if (data?.executionEnabled === false) {
      setMessage('Computer access is disabled until provider setup is complete.');
      return;
    }
    setComputer(true);
    setMessage('');
    if (!bot.desktop || ['stopped', 'interrupted'].includes(bot.desktop.status))
      void operate('start').catch(() => {});
  }
  function forgetArtifacts(removed: string[]) {
    setArtifact((current) => (current && removed.includes(current) ? null : current));
    setFiles((prev) =>
      Object.fromEntries(
        Object.entries(prev).map(([botId, ids]) => [
          botId,
          ids.filter((id) => !removed.includes(id)),
        ]),
      ),
    );
  }
  function attach(id: string) {
    if (attachments.length >= 8) {
      setMessage('Attach up to 8 files.');
      return;
    }
    setFiles((prev) => ({ ...prev, [selected]: [...new Set([...(prev[selected] || []), id])] }));
    setArtifact(null);
  }
  async function uploadFiles(
    chosen: File[],
    attachToDraft = true,
    targetBotId = selected,
    destination?: { driveId: string; folder: string },
  ) {
    if (uploading || !chosen.length) return false;
    const botId = targetBotId,
      room = 8 - (files[botId]?.length || 0);
    if (attachToDraft && chosen.length > room) {
      setMessage(`You can attach ${room} more file${room === 1 ? '' : 's'} to this message.`);
      return false;
    }
    if (chosen.some((file) => file.size > 4_000_000)) {
      setMessage('Choose files up to 4 MB each.');
      return false;
    }
    setUploading(true);
    setMessage('');
    let succeeded = true;
    try {
      for (const file of chosen) {
        const base64 = await readUpload(file);
        const driveUrl = `/api/bots/${encodeURIComponent(botId)}/drive-files`;
        const drive = await api<InspectorDrive>(driveUrl);
        if (destination && destination.driveId !== drive?.id)
          throw new Error('Drive assignment changed. Reopen Files before uploading.');
        if (drive && !drive.ready) await openDrive(session.scope, driveUrl, drive);
        if (!drive && !attachToDraft)
          throw new Error('Assign this bot a project drive before uploading files.');
        const saved = drive
          ? await mutate(driveUrl, {
              driveId: drive.id,
              mode: 'upload',
              folder: destination?.folder,
              name: file.name,
              base64,
              attach: attachToDraft,
            })
          : await mutate('/api/artifacts', {
              name: file.name,
              mime: file.type || 'application/octet-stream',
              base64,
            });
        if (drive) void client.invalidateQueries({ queryKey: ['drive-contents', drive.id] });
        if (attachToDraft) {
          if (
            !saved ||
            typeof saved !== 'object' ||
            !('id' in saved) ||
            typeof saved.id !== 'string'
          )
            throw new Error(
              'The attachment was not confirmed. Check Files before uploading again.',
            );
          const id = saved.id;
          setFiles((prev) => ({ ...prev, [botId]: [...new Set([...(prev[botId] || []), id])] }));
        }
      }
    } catch (error) {
      succeeded = false;
      if (selectedBot.current === botId) setMessage((error as Error).message);
    } finally {
      setUploading(false);
    }
    return succeeded;
  }

  async function onboardingAction(action: OnboardingAction): Promise<boolean> {
    if (
      !data?.bots.some(
        (item) => item.id === action.onboardingBotId && item.templateId === 'onboarding',
      )
    )
      return false;
    if (
      (action.kind === 'bot' || action.kind === 'sample-file') &&
      (uploading ||
        operation.isPending ||
        (!!action.botId && busyGuideBotIds.includes(action.botId)))
    )
      return false;
    setMessage('');
    setDialog(null);
    setAccessBotId(null);
    setArtifact(null);
    setComputer(false);
    setDetails(false);
    setRoster(false);
    setGuided({ botId: action.onboardingBotId, minimized: false, dismissed: false });
    if (action.kind === 'bot' || action.kind === 'sample-file' || action.kind === 'settings') {
      const target = data.bots.find((item) => item.id === action.botId && !item.deletingAt);
      if (!target) {
        setMessage('This bot is no longer available. Return to Onboarding to refresh the guide.');
        return false;
      }
      await navigate({ search: { bot: target.id } });
      session.scope.assertActive();
      if (
        action.kind === 'sample-file' &&
        !(files[target.id] || []).some((id) =>
          data.artifacts.some((file) => file.id === id && file.name === action.file.name),
        ) &&
        !(await uploadFiles(
          [new File([action.file.content], action.file.name, { type: action.file.mime })],
          true,
          target.id,
        ))
      )
        return false;
      if (action.prompt) {
        const text = action.prompt;
        draftVersions.current[target.id] = (draftVersions.current[target.id] || 0) + 1;
        setDrafts((previous) =>
          previous[target.id]?.trim() ? previous : { ...previous, [target.id]: text },
        );
        if (drafts[target.id]?.trim())
          setMessage(
            'Your existing draft was kept. You can copy the suggested message from Getting started.',
          );
      }
      if (action.kind === 'settings') setDialog('settings');
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      return (
        selectedBot.current === target.id &&
        (action.kind !== 'settings' || activeDialog.current === 'settings')
      );
    }
    if (action.kind === 'connections') {
      setConnectionsTarget(action.setupTarget);
      setDialog('connections');
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      return activeDialog.current === 'connections';
    }
    if (action.kind === 'participants') {
      const thread = multiplayerState?.threads.find((item) => item.canManageParticipants);
      if (!thread) {
        setMessage(
          'Open a shared conversation with one of your bots first. You can add a coworker from its conversation details.',
        );
        return false;
      }
      openCollaboration({ kind: 'thread', id: thread.id });
    } else openCollaboration({ kind: 'directory' });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return activeCollaboration.current !== null;
  }

  function forgetBot(id: string) {
    setDrafts((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    setFiles((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    setReplies((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    delete draftVersions.current[id];
    delete replyVersions.current[id];
    delete requestIds.current[id];
    if (selected === id) {
      setDialog(null);
      setComputer(false);
      setMessage('');
    }
  }
  const headerModel = botModelDisplay(bot).running ?? botModelDisplay(bot).configured;
  const botList = (
    <BotSidebar
      sharedBots={multiplayerState?.ownedBots}
      joinedBots={multiplayerState?.joinedBots}
      threads={multiplayerState?.threads}
      sharedSelection={collaboration}
      onSelectShared={openCollaboration}
      onAccess={setAccessBotId}
      bots={data.bots}
      selected={collaboration ? '' : selected}
      filter={filter}
      compact={!panels.leftOpen && !roster}
      interactive={!dialog && !accessBotId && !computer && !artifact && (!details || dockedDetails)}
      onSelect={select}
      onDeleted={forgetBot}
    />
  );
  const searchControls = (
    <div className="roster-header-actions">
      <button
        className="icon-button"
        aria-label="Search bots"
        title="Search bots"
        aria-expanded={searchOpen}
        onClick={() => {
          setSearchOpen(!searchOpen);
          if (searchOpen) setFilter('');
        }}
      >
        <Icon name="search" size={16} />
      </button>
      <button
        className="icon-button"
        aria-label="New bot"
        title="New bot"
        onClick={() => {
          setRoster(false);
          setDialog('new');
        }}
      >
        <Icon name="plus" size={21} />
      </button>
      <button
        className="icon-button desktop-sidebar-toggle"
        aria-label={panels.leftOpen ? 'Collapse bot sidebar' : 'Expand bot sidebar'}
        title={panels.leftOpen ? 'Collapse bot sidebar' : 'Expand bot sidebar'}
        aria-expanded={panels.leftOpen}
        onClick={panels.toggleLeft}
      >
        {panels.leftOpen ? <PanelLeftClose size={17} /> : <PanelLeft size={17} />}
      </button>
    </div>
  );
  const searchField = searchOpen && (
    <label className={`roster-search${roster ? ' mobile-roster-search' : ''}`}>
      <Icon name="search" size={15} />
      <input
        ref={searchInput}
        aria-label="Find a bot"
        placeholder="Find a bot…"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setFilter('');
            setSearchOpen(false);
          }
        }}
      />
      <button
        className="icon-button"
        aria-label="Close bot search"
        onClick={() => {
          setFilter('');
          setSearchOpen(false);
        }}
      >
        <Icon name="close" size={14} />
      </button>
    </label>
  );
  return (
    <div className="workspace-frame">
      {(message || query.error) && (
        <div role="alert" className="workspace-notice">
          <span>{message || 'Connection interrupted. Showing the last saved state.'}</span>
          <button
            className="icon-button"
            aria-label="Dismiss message"
            onClick={() => setMessage('')}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
      <div
        style={panels.style}
        className={`app-shell${artifact ? ' has-artifact' : ''}${!collaboration && details && dockedDetails ? ' has-inspector' : ''}${panels.leftOpen ? '' : ' roster-compact'}`}
      >
        <aside
          className="roster"
          aria-label="Bot sidebar"
          inert={panels.mobile}
          aria-hidden={panels.mobile}
        >
          <header className="roster-heading">
            <Logo />
            {searchControls}
          </header>
          {!roster && panels.leftOpen && searchField}
          {multiplayerSidebar}
          {botList}
          {teamButton}
          <AccountControls
            onSettings={() => {
              setRoster(false);
              setDialog('preferences');
            }}
            compact={!panels.leftOpen}
            onNew={() => setDialog('new')}
            label={session.scope.identity.user.label}
          />
          {panels.leftOpen && (
            <PanelResizeHandle
              side="left"
              value={panels.left}
              min={240}
              max={panels.leftMax}
              onChange={panels.resizeLeft}
            />
          )}
        </aside>
        {collaboration ? (
          collaborationHub
        ) : (
          <>
            <main className="bot-main" aria-label={`${bot.name} conversation`}>
              <header className="bot-heading">
                <div className="flex items-center gap-3">
                  <button
                    className="icon-button mobile-menu"
                    aria-label="Choose bot"
                    onClick={() => {
                      setRoster(true);
                    }}
                  >
                    <Icon name="menu" />
                  </button>
                </div>
                <button
                  className="bot-title"
                  title={headerModel ? `Model: ${modelLabel(headerModel)}` : undefined}
                  aria-label={`${details ? 'Hide' : 'Show'} ${bot.name} details`}
                  aria-expanded={details}
                  onClick={() => setDetails(!details)}
                >
                  <span className="multiplayer-avatar">
                    <Avatar
                      name={bot.name}
                      botId={bot.id}
                      config={bot.avatar}
                      state={avatarState}
                      eventKey={reaction.key}
                    />
                    <SharedBotBadge
                      bot={multiplayerState?.ownedBots.find((item) => item.id === bot.id)}
                    />
                  </span>
                  <span className="bot-title-copy">
                    <h1>{bot.name}</h1>
                    <span>Owned by you</span>
                  </span>
                </button>
                <div className="flex items-center gap-2">
                  {!details && (
                    <button
                      className="icon-button sidebar-reopen"
                      aria-label="Show bot details"
                      title="Show bot details"
                      aria-expanded={false}
                      onClick={() => setDetails(true)}
                    >
                      <Icon name="panel" />
                    </button>
                  )}
                </div>
              </header>
              {bot.deletingAt && (
                <div role="status" className="notice">
                  This bot is being deleted. Use its sidebar menu to finish cleanup.
                </div>
              )}
              <div className="chat-workspace">
                <Conversation
                  disabledNotice={disabledNotice}
                  guide={guidePanel}
                  key={bot.id}
                  readable={
                    !dialog && !computer && !artifact && !roster && (!details || dockedDetails)
                  }
                  bot={bot}
                  bots={data.bots}
                  pendingMessages={pendingMessages[bot.id] || noPending}
                  avatarState={avatarState}
                  avatarEvent={reaction.key}
                  avatarInteractive={!details && !dialog && !computer && !artifact}
                  onCustomize={() => setDialog('avatar')}
                  artifacts={data.artifacts}
                  replyTo={replies[selected] || null}
                  onReply={quote}
                  onClearReply={() => quote(null)}
                  initialDraft={prompt}
                  onDraft={editPrompt}
                  attachments={attachments}
                  onRemove={(id) =>
                    setFiles((prev) => ({
                      ...prev,
                      [selected]: attachments.filter((x) => x !== id),
                    }))
                  }
                  onSend={send}
                  onArtifact={setArtifact}
                  onPreviousAttachments={() => setDialog('attachments')}
                  onAttach={() => {
                    setDetails(true);
                    setTab('library');
                  }}
                  onUploadFiles={(chosen) => void uploadFiles(chosen)}
                  uploading={uploading}
                  onStop={async (taskId) => {
                    await mutate(`/api/tasks/${taskId}/cancel`);
                  }}
                  onSendNow={(taskId) => mutate(`/api/tasks/${taskId}/send-now`)}
                  onCancelQueued={(taskId) => mutate(`/api/tasks/${taskId}/cancel`)}
                  busy={operation.isPending || uploading}
                  enabled={
                    data.agentConfigured && data.executionEnabled !== false && !bot.deletingAt
                  }
                />
              </div>
            </main>
            {(dockedDetails || details) && (
              <InspectorPanel
                profile={
                  <div className="inspector-profile">
                    <button
                      className="avatar-edit-button"
                      aria-label={`Customize ${bot.name} avatar`}
                      onClick={() => setDialog('avatar')}
                    >
                      <Avatar
                        key={bot.id}
                        name={bot.name}
                        botId={bot.id}
                        config={bot.avatar}
                        state={avatarState}
                        eventKey={reaction.key}
                        interactive={!dialog && !computer && !artifact}
                      />
                    </button>
                    <h2>{bot.name}</h2>
                  </div>
                }
                open={details}
                docked={dockedDetails}
                onSettings={() => setDialog('settings')}
                title={`${bot.name}’s space`}
                onClose={() => {
                  setDetails(false);
                  if (dockedDetails)
                    requestAnimationFrame(() =>
                      document.querySelector<HTMLButtonElement>('.bot-heading .bot-title')?.focus(),
                    );
                }}
                resizeHandle={
                  <PanelResizeHandle
                    side="right"
                    value={panels.right}
                    min={260}
                    max={panels.rightMax}
                    onChange={panels.resizeRight}
                  />
                }
              >
                <aside className="bot-inspector" aria-label="Bot details">
                  <BotModel bot={bot} onSettings={() => setDialog('model')} />
                  <div className="inspector-tabs" aria-label="Bot details">
                    <button
                      aria-pressed={tab === 'activity'}
                      className={tab === 'activity' ? 'active' : ''}
                      onClick={() => setTab('activity')}
                    >
                      Overview
                    </button>
                    <button
                      aria-pressed={tab === 'library'}
                      className={tab === 'library' ? 'active' : ''}
                      onClick={() => setTab('library')}
                    >
                      Files
                    </button>
                  </div>
                  {tab === 'library' ? (
                    <InspectorDriveFiles
                      key={bot.id}
                      botId={bot.id}
                      bots={data.bots}
                      uploading={uploading}
                      onUpload={(chosen, driveId, folder) =>
                        void uploadFiles(chosen, false, bot.id, { driveId, folder })
                      }
                      onAttach={(id) => {
                        attach(id);
                        void client.invalidateQueries({ queryKey: ['workspace'] });
                        if (!dockedDetails) setDetails(false);
                      }}
                    />
                  ) : (
                    <>
                      <BotSchedule key={`schedule-${bot.id}`} bot={bot} />
                      <ComputerPreview bot={bot} onOpen={openComputer} enabled={!computer} />
                      <RecentActivity
                        key={`activity-${bot.id}`}
                        bot={bot}
                        onSettings={() => setDialog('diagnostics')}
                        onCancel={(taskId) => {
                          void mutate(`/api/tasks/${taskId}/cancel`).catch(() => {});
                        }}
                      />
                      <InspectorBotResources
                        bot={bot}
                        onUseSkill={(name) => {
                          editPrompt(
                            prompt.trim()
                              ? `Use the ${name} skill.\n\n${prompt}`
                              : `Use the ${name} skill to `,
                          );
                          if (!dockedDetails) setDetails(false);
                          requestAnimationFrame(() => document.getElementById('prompt')?.focus());
                        }}
                      />
                    </>
                  )}
                </aside>
              </InspectorPanel>
            )}
          </>
        )}
        {dialog === 'attachments' && (
          <Modal title="Previous attachments" onClose={() => setDialog(null)}>
            <div className="artifact-grid">
              {data.artifacts.map((item) => (
                <ArtifactCard
                  key={item.id}
                  compact
                  artifact={item}
                  onOpen={() => {
                    setDialog(null);
                    setArtifact(item.id);
                  }}
                />
              ))}
              {!data.artifacts.length && <p>No saved attachments yet.</p>}
            </div>
          </Modal>
        )}
        {roster && (
          <Modal title="Bots" onClose={() => setRoster(false)}>
            <div className="mobile-roster-toolbar">{searchControls}</div>
            {searchField}
            {multiplayerSidebar}
            {botList}
            {teamButton}
            <AccountControls
              onSettings={() => {
                setRoster(false);
                setDialog('preferences');
              }}
              label={session.scope.identity.user.label}
            />
          </Modal>
        )}
        {accessBotId && data.bots.some((item) => item.id === accessBotId) && (
          <BotDialog
            key={`access-${accessBotId}`}
            bot={data.bots.find((item) => item.id === accessBotId)}
            initialSection="collaboration"
            onClose={() => setAccessBotId(null)}
          />
        )}
        {preferences}
        {settingsConnections && (
          <SettingsDialog
            accountName={session.scope.identity.user.label}
            initialSection="connections"
            onClose={() => setSettingsConnections(false)}
            onLogout={session.logout}
            onAuthRequired={session.invalidate}
          />
        )}
        {dialog === 'connections' && (
          <SettingsDialog
            accountName={session.scope.identity.user.label}
            initialSection="connections"
            connectionsTarget={connectionsTarget}
            onClose={() => {
              setDialog(null);
              setConnectionsTarget(undefined);
            }}
            onLogout={session.logout}
            onAuthRequired={session.invalidate}
          />
        )}
        {computer && (
          <DesktopViewer
            key={bot.id}
            bot={bot}
            operate={operate}
            onClose={() => setComputer(false)}
            error={message}
          />
        )}
        {dialog === 'new' && <BotDialog onClose={() => setDialog(null)} onCreated={select} />}
        {(dialog === 'settings' ||
          dialog === 'model' ||
          dialog === 'diagnostics' ||
          dialog === 'avatar') && (
          <BotDialog
            key={`${bot.id}:${dialog}`}
            initialSection={
              dialog === 'model' ? 'model' : dialog === 'diagnostics' ? 'diagnostics' : 'general'
            }
            bot={bot}
            onConnections={() => setSettingsConnections(true)}
            appearanceOpen={dialog === 'avatar'}
            onClose={() => setDialog(null)}
          />
        )}
        {artifact && (
          <ArtifactPreview
            key={artifact}
            id={artifact}
            onClose={() => setArtifact(null)}
            onAttach={attach}
            onRemoved={forgetArtifacts}
          />
        )}
      </div>
    </div>
  );
}
