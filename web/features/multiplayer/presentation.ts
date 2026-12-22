import type {
  MultiplayerBot,
  MultiplayerThreadSummary,
} from '../../../shared/contracts/multiplayer.ts';
export function accessLabel(bot: MultiplayerBot) {
  return bot.access === 'owner'
    ? 'Owner'
    : bot.access === 'chat'
      ? 'Can chat'
      : bot.access === 'request'
        ? 'Requests only'
        : 'Invitation required';
}
export function visibilityLabel(bot: MultiplayerBot) {
  return bot.visibility === 'company'
    ? 'Company'
    : bot.visibility === 'invited'
      ? 'Selected coworkers'
      : 'Private';
}
export function ownerDisclosure(bot: MultiplayerBot) {
  return `${bot.owner.label} owns this bot and can view this conversation.`;
}
export function threadStatusLabel(thread: MultiplayerThreadSummary) {
  return {
    draft: 'Draft',
    pending: 'Waiting for owner approval',
    open: 'Open',
    declined: 'Declined',
    closed: 'Closed',
    revoked: 'Access revoked',
    expired: 'Expired',
  }[thread.status];
}
export function threadIsWorking(thread: { tasks: { status: string }[] }) {
  return thread.tasks.some((task) => ['queued', 'dispatching', 'running'].includes(task.status));
}

/** Counts decisions the current viewer can make, rather than all pending work. */
export function multiplayerInboxCount(
  state:
    | Pick<
        import('../../../shared/contracts/multiplayer.ts').MultiplayerState,
        'invitations' | 'threads'
      >
    | undefined,
): number {
  return (
    (state?.invitations.filter((invitation) => invitation.status === 'pending').length ?? 0) +
    (state?.threads.filter(needsApproval).length ?? 0)
  );
}

/** Input summaries are already scoped by the server; never borrow another bot's preview. */
export function sharedBotActivity(
  bot: MultiplayerBot,
  threads: readonly MultiplayerThreadSummary[],
): { thread: MultiplayerThreadSummary | undefined; preview: string } {
  const latest = threads
    .filter(
      (thread) =>
        thread.bot.id === bot.id &&
        (thread.bot.access === 'chat' || thread.bot.access === 'request') &&
        thread.status !== 'revoked' &&
        thread.status !== 'expired',
    )
    .reduce<MultiplayerThreadSummary | undefined>(
      (latest, thread) => (!latest || thread.updatedAt > latest.updatedAt ? thread : latest),
      undefined,
    );
  return {
    thread: latest,
    preview:
      latest?.lastMessage.replace(/[#*`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 180) ||
      accessLabel(bot),
  };
}
export function visibleSharedBots(
  bots: readonly MultiplayerBot[],
  filter: string,
  threads: readonly MultiplayerThreadSummary[] = [],
): MultiplayerBot[] {
  const query = filter.trim().toLocaleLowerCase();
  // Existing authorized conversations do not require joining a bot to stay discoverable.
  const conversationBots = threads
    .filter(
      (thread) => thread.ownerCanView && thread.status !== 'revoked' && thread.status !== 'expired',
    )
    .sort((a, b) => a.updatedAt - b.updatedAt)
    .map((thread) => thread.bot);
  const candidates = new Map(conversationBots.map((bot) => [bot.id, bot]));
  const conversationIds = new Set(candidates.keys());
  for (const bot of bots) candidates.set(bot.id, bot);
  return [...candidates.values()].filter(
    (bot) =>
      (bot.joined || conversationIds.has(bot.id)) &&
      bot.visibility !== 'private' &&
      (bot.access === 'chat' || bot.access === 'request') &&
      (!query || `${bot.name} ${bot.owner.label}`.toLocaleLowerCase().includes(query)),
  );
}

export function needsApproval(thread: Pick<MultiplayerThreadSummary, 'canApprove' | 'status'>) {
  return thread.canApprove && thread.status === 'pending';
}

/**
 * A bot thread behind a people conversation belongs to that conversation; it is
 * not a separate chat. Members never see it listed on its own, so nobody writes
 * there thinking it is private. Pending approvals stay visible to the approver.
 */
export function hideConversationThreads<T extends { threads: MultiplayerThreadSummary[] }>(
  state: T,
  conversations: readonly { bots: readonly { threadId?: string }[] }[],
): T {
  const hidden = new Set(
    conversations.flatMap((conversation) =>
      conversation.bots.flatMap((bot) => (bot.threadId ? [bot.threadId] : [])),
    ),
  );
  if (!hidden.size) return state;
  return {
    ...state,
    threads: state.threads.filter((thread) => !hidden.has(thread.id) || needsApproval(thread)),
  };
}

/** "Maya is typing…", "Maya and Jordan are typing…", or "Several people are typing…". */
export function typingLabel(people: readonly { label: string }[]): string {
  const names = people.map((person) => person.label.split(/\s+/u)[0] || person.label);
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return 'Several people are typing…';
}

export const BOT_CONVERSATION_PREVIEW = 3;
/**
 * Conversations nested under a bot in the sidebar, newest first. Archived ones move to
 * their own list; the open conversation always stays in whichever list holds it.
 */
export function botConversations(
  threads: readonly MultiplayerThreadSummary[],
  botId: string,
  { selected, expanded = false }: { selected?: string; expanded?: boolean } = {},
): {
  visible: MultiplayerThreadSummary[];
  activeCount: number;
  archived: MultiplayerThreadSummary[];
} {
  const mine = threads
    .filter((thread) => thread.bot.id === botId || thread.sourceBot?.id === botId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const active = mine.filter((thread) => !thread.archived);
  const visible = expanded
    ? active
    : active.filter((thread, index) => index < BOT_CONVERSATION_PREVIEW || thread.id === selected);
  return {
    visible,
    activeCount: active.length,
    archived: mine.filter((thread) => thread.archived),
  };
}
