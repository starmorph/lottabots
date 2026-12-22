import { createHash } from 'node:crypto';
import type { Authorization } from '../../shared/contracts/entities.ts';
import type {
  MultiplayerBot,
  MultiplayerPerson,
  MultiplayerThread,
  MultiplayerThreadStatus,
} from '../../shared/contracts/multiplayer.ts';
import {
  PEOPLE_CONVERSATION_MAX_BOTS,
  PEOPLE_CONVERSATION_MAX_MEMBERS,
  PEOPLE_CONVERSATION_TITLE_MAX_LENGTH,
  PEOPLE_MESSAGE_MAX_LENGTH,
  peopleConversationTitle,
  type PeopleConversation,
  type PeopleConversationPage,
  PEOPLE_HISTORY_LIMIT,
  type PeopleConversationBot,
  type PeopleConversationCandidate,
  type PeopleConversationCandidates,
  type PeopleConversationList,
  type PeopleConversationMessage,
  type PeopleConversationSummary,
} from '../../shared/contracts/people-conversations.ts';
import { record } from '../../shared/contracts/validation.ts';
import {
  conversationMessages,
  conversationTail,
  conversationReadTime,
  deleteConversationMessage,
  directKey,
  findConversation,
  findConversationMessage,
  findCreatedConversation,
  findDirectConversation,
  insertConversation,
  insertConversationMessage,
  listConversations,
  publishConversationMessage,
  updateConversation,
  type ConversationBotLink,
  type ConversationMessageData,
  type ConversationRow,
} from '../storage/people-conversations.ts';
import type { Store } from '../store.ts';
import type { CompanyIdentity } from '../tenancy/store.ts';
import type { Publication } from './access.ts';
import { boundedText, denied, identifiers, identifierValue, MultiplayerError } from './policy.ts';
import type { MultiplayerService } from './service.ts';
import { MemoryTypingStore, type TypingStore } from './typing.ts';

import { botContextPrompt, projectConversationThread } from './conversation-thread.ts';
export { botContextPrompt } from './conversation-thread.ts';

type Threads = Pick<
  MultiplayerService,
  | 'tenancy'
  | 'store'
  | 'identity'
  | 'publication'
  | 'ensureOwned'
  | 'directory'
  | 'dto'
  | 'access'
  | 'thread'
  | 'createThread'
  | 'message'
  | 'participant'
>;
type PhotoLookup = {
  photoUrls(viewer: Authorization, userIds: readonly string[]): Promise<Map<string, string>>;
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function uniqueViolation(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code: unknown }).code === '23505'
  );
}
/** Called under the conversation lock. A timestamp is also a read cursor. */
function nextMessageTime(row: ConversationRow): number {
  return Math.max(Date.now(), Number(row.updated_at) + 1);
}
/**
 * Conversations between company members. A bot that joins can read the whole
 * conversation: when someone @mentions it, it receives everything said since it
 * last replied, through its ordinary shared-bot thread, so every existing grant,
 * approval and revocation applies and its owner can read what it saw.
 */
export class PeopleConversations {
  private readonly threads: Threads;
  private readonly photos: PhotoLookup | undefined;
  private readonly photoCache = new Map<string, { expiresAt: number; url: string | null }>();
  private readonly botActions = new Map<string, Promise<unknown>>();
  private readonly typingStore: TypingStore;
  constructor(
    threads: Threads,
    photos?: PhotoLookup,
    typing: TypingStore = new MemoryTypingStore(),
  ) {
    this.threads = threads;
    this.photos = photos;
    this.typingStore = typing;
  }

  /** Everyone typing in each conversation except the viewer, keyed by conversation ID. */
  private async othersTyping(scope: Authorization, ids: readonly string[]) {
    const typing = await this.typingStore.typing(ids);
    for (const [id, people] of typing) {
      const others = people.filter((person) => person.id !== scope.userId);
      if (others.length) typing.set(id, others);
      else typing.delete(id);
    }
    return typing;
  }

  /** Members are stored as plain identities; photos are looked up fresh (briefly cached). */
  private async withPhotos(scope: Authorization, people: readonly MultiplayerPerson[]) {
    const now = Date.now(),
      missing = [
        ...new Set(
          people
            .map((person) => person.id)
            .filter((id) => (this.photoCache.get(`${scope.userId}:${id}`)?.expiresAt ?? 0) <= now),
        ),
      ];
    if (this.photos && missing.length) {
      const urls = await this.photos.photoUrls(scope, missing);
      for (const id of missing)
        this.photoCache.set(`${scope.userId}:${id}`, {
          expiresAt: now + 60_000,
          url: urls.get(id) ?? null,
        });
      if (this.photoCache.size > 2000)
        for (const [key, value] of this.photoCache)
          if (value.expiresAt <= now) this.photoCache.delete(key);
    }
    return (person: MultiplayerPerson): MultiplayerPerson => {
      const url = this.photoCache.get(`${scope.userId}:${person.id}`)?.url;
      const { photoUrl: _stale, ...plain } = person;
      return url ? { ...plain, photoUrl: url } : plain;
    };
  }
  private get tenancy() {
    return this.threads.tenancy;
  }

  async list(scope: Authorization): Promise<PeopleConversationList> {
    const actor = await this.threads.identity(scope);
    const rows = (await listConversations(this.threads.store(scope))).filter((row) =>
      this.member(row, scope, actor),
    );
    const photo = await this.withPhotos(
      scope,
      rows.flatMap((row) => row.json.members),
    );
    const typing = await this.othersTyping(
      scope,
      rows.map((row) => row.id),
    );
    return {
      conversations: rows.map((row) => {
        const summary = this.summary(scope, row, actor),
          people = typing.get(row.id);
        return {
          ...summary,
          members: summary.members.map(photo),
          lastAuthor: summary.lastAuthor && photo(summary.lastAuthor),
          ...(people ? { typing: people.map(photo) } : {}),
        };
      }),
    };
  }

  async create(scope: Authorization, value: unknown): Promise<PeopleConversation> {
    const input = record(value),
      requestId = identifierValue(input.requestId, 'Request ID'),
      title = boundedText(input.title, 'Title', PEOPLE_CONVERSATION_TITLE_MAX_LENGTH, true),
      memberIds = identifiers(input.memberIds, PEOPLE_CONVERSATION_MAX_MEMBERS - 1).filter(
        (id) => id !== scope.userId,
      );
    if (!memberIds.length) throw new MultiplayerError('Choose at least one coworker.');
    const actor = await this.threads.identity(scope);
    const others: CompanyIdentity[] = [];
    for (const id of memberIds) {
      const person = await this.tenancy.companyMember(scope, id);
      if (!person) denied();
      others.push(person);
    }
    const store = this.threads.store(scope);
    const key = others.length === 1 ? directKey([scope.userId, others[0].user.id]) : null;
    if (key) {
      const existing = await findDirectConversation(store, actor.company.id, key);
      if (existing && this.member(existing, scope, actor))
        return this.conversation(scope, existing.id);
    }
    const digest = hash({ memberIds: [...memberIds].sort(), title: key ? '' : title });
    let id: string;
    try {
      id = await store.transaction(async () => {
        await this.threads.identity(scope);
        const prior = await findCreatedConversation(store, scope.userId, requestId);
        if (prior) {
          if (prior.json.digest !== digest)
            throw new MultiplayerError('Request ID already used with different people.', 409);
          return prior.id;
        }
        const members = [actor, ...others];
        const saved = await insertConversation(store, {
          workspaceId: scope.workspaceId,
          company_id: actor.company.id,
          created_by_user_id: scope.userId,
          member_user_ids: members.map((member) => member.user.id),
          member_workspace_ids: members.map((member) => member.scope.workspaceId),
          direct_key: key,
          request_id: requestId,
          now: Date.now(),
          json: {
            title: key ? '' : title,
            members: members.map((member) => member.user),
            bots: [],
            digest,
          },
        });
        return saved.id;
      });
    } catch (error) {
      // Both people can open the same direct conversation at once; one row wins.
      if (!key || !uniqueViolation(error)) throw error;
      const existing = await findDirectConversation(store, actor.company.id, key);
      if (!existing || !this.member(existing, scope, actor)) throw error;
      id = existing.id;
    }
    this.tenancy.notifyConversation(
      [scope.workspaceId, ...others.map((member) => member.scope.workspaceId)],
      actor.company.id,
      { kind: 'conversation', id },
    );
    return this.conversation(scope, id);
  }

  async conversation(
    scope: Authorization,
    id: string,
    after?: string,
  ): Promise<PeopleConversationPage> {
    const { actor, row, owner, tail, saved } = await this.threads
      .store(scope)
      .transaction(async () => {
        const actor = await this.threads.identity(scope);
        const row = await this.visible(scope, id, actor);
        const owner =
          row.workspace_id === scope.workspaceId
            ? actor
            : await this.tenancy.companyWorkspaceOwner(scope, row.workspace_id);
        const store = this.threads.store(scope);
        // A linked bot can change or lose visibility independently of the
        // append-only human timeline. Always rebuild that projection.
        const tail =
          after && !row.json.bots.length
            ? await conversationTail(store, row.id, identifierValue(after), PEOPLE_HISTORY_LIMIT)
            : undefined;
        const saved = tail ?? (await conversationMessages(store, row.id, PEOPLE_HISTORY_LIMIT));
        return { actor, row, owner, tail, saved };
      });
    const messages: PeopleConversationMessage[] = saved.map((message) => {
      const author =
        row.json.members.find((member) => member.id === message.author_user_id) ??
        message.json.author;
      if (message.json.event)
        return {
          id: message.id,
          kind: 'system',
          content: `${author.label} ${message.json.event === 'bot-added' ? 'added' : 'removed'} ${message.json.botName ?? 'a bot'}`,
          createdAt: Number(message.created_at),
          author,
        };
      return {
        id: message.id,
        kind: 'person',
        content: message.json.content,
        createdAt: Number(message.created_at),
        author,
        ...(message.json.botId
          ? { to: { id: message.json.botId, name: message.json.botName ?? 'Bot' } }
          : {}),
      };
    });
    const bots: PeopleConversationBot[] = [];
    for (const link of row.json.bots) {
      const state = await this.botState(scope, link);
      if (!state) continue;
      bots.push(state.bot);
      messages.push(...state.messages);
    }
    messages.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const summary = this.summary(scope, row, actor);
    const photo = await this.withPhotos(scope, row.json.members);
    const typing = (await this.othersTyping(scope, [row.id])).get(row.id);
    return {
      ...summary,
      members: summary.members.map(photo),
      lastAuthor: summary.lastAuthor && photo(summary.lastAuthor),
      ...(typing ? { typing: typing.map(photo) } : {}),
      ...(tail ? { deltaFrom: after } : {}),
      readTargetId: saved.at(-1)?.id ?? (tail ? after : undefined),
      messages: messages.map((message) =>
        message.author ? { ...message, author: photo(message.author) } : message,
      ),
      canSend: summary.canSend && !!owner && owner.company.id === row.company_id,
      updatedAt: Math.max(summary.updatedAt, ...messages.map((message) => message.createdAt)),
      bots,
    };
  }

  async message(
    scope: Authorization,
    id: string,
    value: unknown,
    after?: string,
  ): Promise<PeopleConversationPage> {
    if (after) identifierValue(after);
    const input = record(value),
      requestId = identifierValue(input.requestId, 'Request ID'),
      content = boundedText(input.content, 'Message', PEOPLE_MESSAGE_MAX_LENGTH),
      botId = input.botId === undefined ? undefined : identifierValue(input.botId, 'Bot ID');
    if (botId) {
      const key = identifierValue(id);
      const sent = await this.serialized(key, () =>
        this.ask(scope, key, requestId, content, botId),
      );
      await this.typingStore.clear(sent.id, scope.userId);
      return sent;
    }
    const committed = await this.withConversation(
      scope,
      id,
      async (store, row, actor) => {
        if (await this.previousMessage(store, row.id, scope.userId, requestId, content))
          return undefined;
        const now = nextMessageTime(row);
        await insertConversationMessage(
          store,
          row,
          scope.userId,
          requestId,
          {
            content,
            author: actor.user,
            digest: hash({ content }),
          },
          now,
        );
        await updateConversation(store, row.id, this.touched(row, scope.userId, content, now), now);
        return { row, now };
      },
      false,
    );
    // Notify only after commit. Replaying a receipt must not publish again.
    await this.typingStore.clear(id, scope.userId);
    if (committed)
      this.tenancy.notifyConversation(
        committed.row.member_workspace_ids,
        committed.row.company_id,
        { kind: 'conversation', id, updatedAt: committed.now },
      );
    return this.conversation(scope, id, after);
  }

  /** Short-lived and unpersisted: a member's signal that they are composing a message. */
  async typing(scope: Authorization, id: string, value: unknown): Promise<{ ok: true }> {
    const active = record(value).active;
    if (typeof active !== 'boolean')
      throw new MultiplayerError('Typing state must be true or false.');
    const { actor, row } = await this.threads.store(scope).transaction(async () => {
      const actor = await this.threads.identity(scope);
      const row = await this.visible(scope, id, actor);
      return { actor, row };
    });
    if (active) await this.typingStore.touch(row.id, actor.user);
    else await this.typingStore.clear(row.id, scope.userId);
    this.tenancy.notifyConversation(
      row.member_workspace_ids.filter((workspaceId) => workspaceId !== scope.workspaceId),
      row.company_id,
      { kind: 'typing', id: row.id, userId: scope.userId, active },
    );
    return { ok: true };
  }

  async read(scope: Authorization, id: string, value: unknown = {}): Promise<{ ok: true }> {
    const input = record(value);
    const target =
      input.readThroughId === undefined ? undefined : identifierValue(input.readThroughId);
    await this.withConversation(
      scope,
      id,
      async (store, row) => {
        // Older clients explicitly mark the whole conversation read.
        const through =
          target === undefined
            ? Number(row.updated_at)
            : await conversationReadTime(store, row.id, target);
        if (through === undefined)
          throw new MultiplayerError('Message is no longer available.', 409);
        if ((row.json.reads?.[scope.userId] ?? 0) >= through) return;
        await updateConversation(store, row.id, {
          ...row.json,
          reads: { ...row.json.reads, [scope.userId]: through },
        });
      },
      false,
    );
    return { ok: true };
  }

  async candidates(scope: Authorization, id: string): Promise<PeopleConversationCandidates> {
    const actor = await this.threads.identity(scope);
    const row = await this.visible(scope, id, actor);
    const publications = new Map<string, Publication>();
    for (const bot of await this.threads.store(scope).bots()) {
      if (bot.multiplayerExecution) continue;
      try {
        publications.set(bot.id, await this.threads.ensureOwned(scope, bot.id));
      } catch (error) {
        if (!(error instanceof MultiplayerError)) throw error;
      }
    }
    for (const bot of (await this.threads.directory(scope)).bots)
      if (!publications.has(bot.id))
        publications.set(bot.id, await this.threads.publication(scope, bot.id));
    const others = await this.others(scope, row);
    const bots: PeopleConversationCandidate[] = [];
    for (const p of publications.values()) {
      const bot = await this.threads.dto(scope, p);
      if (row.json.bots.some((link) => link.botId === p.bot_id)) continue;
      bots.push({ bot, ...(await this.eligibility(scope, p, bot, others)) });
    }
    bots.sort(
      (a, b) => Number(b.eligible) - Number(a.eligible) || a.bot.name.localeCompare(b.bot.name),
    );
    return { bots };
  }

  async addBot(scope: Authorization, id: string, value: unknown): Promise<PeopleConversation> {
    const key = identifierValue(id);
    return this.serialized(key, () => this.addBotLocked(scope, key, value));
  }

  private async addBotLocked(
    scope: Authorization,
    id: string,
    value: unknown,
  ): Promise<PeopleConversation> {
    const botId = identifierValue(record(value).botId, 'Bot ID');
    const actor = await this.threads.identity(scope);
    const row = await this.visible(scope, id, actor);
    if (row.json.bots.some((link) => link.botId === botId)) return this.conversation(scope, id);
    const p = await this.threads.publication(scope, botId);
    const bot = await this.threads.dto(scope, p);
    const verdict = await this.eligibility(scope, p, bot, await this.others(scope, row));
    if (!verdict.eligible) throw new MultiplayerError(verdict.reason, 409);
    await this.withConversation(scope, id, async (store, current, actor) => {
      if (current.json.bots.some((link) => link.botId === botId)) return;
      if (current.json.bots.length >= PEOPLE_CONVERSATION_MAX_BOTS)
        throw new MultiplayerError(
          `A conversation can include up to ${PEOPLE_CONVERSATION_MAX_BOTS} bots.`,
          409,
        );
      // Members may have changed while eligibility was checked outside this lock.
      if (current.member_user_ids.join() !== row.member_user_ids.join())
        throw new MultiplayerError('People in this conversation changed. Try again.', 409);
      const now = nextMessageTime(current);
      const link: ConversationBotLink = {
        botId,
        name: bot.name,
        ...(bot.avatar ? { avatar: bot.avatar } : {}),
        addedBy: scope.userId,
        addedAt: now,
      };
      await this.event(store, current, actor, 'bot-added', link, now);
      await updateConversation(
        store,
        current.id,
        { ...current.json, bots: [...current.json.bots, link] },
        now,
      );
    });
    return this.conversation(scope, id);
  }

  async removeBot(scope: Authorization, id: string, botId: string): Promise<PeopleConversation> {
    const key = identifierValue(id);
    return this.serialized(key, () => this.removeBotLocked(scope, key, botId));
  }

  private async removeBotLocked(
    scope: Authorization,
    id: string,
    botId: string,
  ): Promise<PeopleConversation> {
    await this.withConversation(scope, id, async (store, row, actor) => {
      const link = row.json.bots.find((item) => item.botId === botId);
      if (!link) return;
      const now = nextMessageTime(row);
      await this.event(store, row, actor, 'bot-removed', link, now);
      await updateConversation(
        store,
        row.id,
        { ...row.json, bots: row.json.bots.filter((item) => item.botId !== botId) },
        now,
      );
    });
    return this.conversation(scope, id);
  }

  private async ask(
    scope: Authorization,
    id: string,
    requestId: string,
    content: string,
    botId: string,
  ): Promise<PeopleConversation> {
    // The bot reads everything said since it last spoke here, as the asker sees it.
    const before = await this.conversation(scope, id);
    const snapshot = await this.visible(scope, id, await this.threads.identity(scope));
    const selected = snapshot.json.bots.find((item) => item.botId === botId);
    if (!selected) throw new MultiplayerError('Add this bot to the conversation first.', 409);
    const status = await this.requesterStatus(scope, selected);
    const planned = await this.withConversation(scope, id, async (store, row, actor) => {
      const link = row.json.bots.find((item) => item.botId === botId);
      if (!link || link.addedAt !== selected.addedAt || link.threadId !== selected.threadId)
        denied();
      const prior = await this.previousMessage(
        store,
        row.id,
        scope.userId,
        requestId,
        content,
        botId,
      );
      if (prior) {
        if (prior.json.delivered) return null;
        const delivery = prior.json.delivery;
        if (
          !delivery ||
          delivery.addedAt !== link.addedAt ||
          delivery.previousThreadId !== link.threadId
        )
          throw new MultiplayerError(
            'The original bot conversation changed. Check it before sending again.',
            409,
          );
        return { row, link, message: prior, delivery, replay: true };
      }
      if (status === 'pending')
        throw new MultiplayerError(
          `${link.name} is waiting for its owner to approve the first request.`,
          409,
        );
      const delivery = {
        addedAt: link.addedAt,
        previousThreadId: link.threadId,
        targetThreadId: status === 'open' ? link.threadId : undefined,
        contextThrough: before.updatedAt,
      };
      const now = nextMessageTime(row);
      const botPrompt = botContextPrompt(
        before.messages.filter(
          (message) =>
            message.createdAt > (link.seenUntil ?? 0) &&
            message.kind !== 'system' &&
            message.bot?.id !== botId &&
            // The bot already has its own direct and forwarded messages.
            message.to?.id !== botId,
        ),
        actor.user.label,
        content,
      );
      const json: ConversationMessageData = {
        content,
        author: actor.user,
        digest: hash({ content, botId }),
        botId,
        botName: link.name,
        botPrompt,
        delivery,
        delivered: false,
      };
      await insertConversationMessage(store, row, scope.userId, requestId, json, now);
      const message = await findConversationMessage(store, row.id, scope.userId, requestId);
      if (!message) denied();
      return { row, link, message, delivery, replay: false };
    });
    if (!planned) return this.conversation(scope, id);
    const { row, link, message, delivery } = planned;
    const prompt = message.json.botPrompt ?? content;
    // Idempotent per sender and message: a retried request reuses the same thread work.
    const threadRequestId = `pc-${hash({ id, userId: scope.userId, requestId }).slice(0, 40)}`;
    let threadId = delivery.targetThreadId,
      requesterId = link.requesterId;
    try {
      if (threadId) {
        if (!planned.replay) await this.syncParticipants(scope, row, link);
        await this.threads.message(
          scope,
          threadId,
          { requestId: threadRequestId, prompt },
          row.member_user_ids,
        );
      } else {
        const thread = await this.threads.createThread(
          scope,
          botId,
          {
            requestId: threadRequestId,
            prompt,
            title:
              `With ${peopleConversationTitle(row.json.members, scope.userId, row.json.title)}`.slice(
                0,
                PEOPLE_CONVERSATION_TITLE_MAX_LENGTH,
              ),
          },
          row.member_user_ids,
        );
        threadId = thread.id;
        requesterId = scope.userId;
      }
    } catch (error) {
      // Never discard an earlier reservation on replay. A refusal now says
      // nothing about whether the original request reached its thread.
      if (!planned.replay && error instanceof MultiplayerError)
        await this.withConversation(scope, id, async (store) => {
          const current = await findConversationMessage(store, row.id, scope.userId, requestId);
          if (current && !current.json.delivered)
            await deleteConversationMessage(store, current.id);
        });
      throw error;
    }
    const linked = await this.withConversation(scope, id, async (store, current) => {
      const saved = await findConversationMessage(store, current.id, scope.userId, requestId);
      if (!saved || saved.id !== message.id) denied();
      // A late confirmation must appear after any already acknowledged human posts.
      const createdAt = Math.max(Number(saved.created_at), Number(current.updated_at) + 1);
      await publishConversationMessage(store, saved.id, createdAt);
      const bots = current.json.bots.map((item) =>
        item.botId === botId && item.addedAt === link.addedAt
          ? {
              ...item,
              threadId,
              requesterId,
              seenUntil: Math.max(item.seenUntil ?? 0, delivery.contextThrough),
            }
          : item,
      );
      const summary = this.touched(current, scope.userId, content, createdAt);
      await updateConversation(store, current.id, { ...summary, bots }, createdAt);
      return bots.find((item) => item.botId === botId && item.addedAt === link.addedAt);
    });
    if (linked && threadId) await this.syncParticipants(scope, row, linked);
    return this.conversation(scope, id);
  }

  /** Everyone in the conversation already has bot access; the requester shares the thread with them. */
  private async syncParticipants(
    scope: Authorization,
    row: ConversationRow,
    link: ConversationBotLink,
  ): Promise<void> {
    if (!link.threadId || !link.requesterId) return;
    const requester = await this.tenancy.companyMember(scope, link.requesterId);
    if (!requester) return;
    let thread: MultiplayerThread;
    try {
      thread = await this.threads.thread(requester.scope, link.threadId);
    } catch (error) {
      if (error instanceof MultiplayerError) return;
      throw error;
    }
    if (thread.status !== 'open' || !thread.canManageParticipants) return;
    const present = new Set([
      thread.requester.id,
      thread.bot.owner.id,
      ...thread.participants.map((person) => person.id),
    ]);
    for (const member of row.json.members) {
      if (present.has(member.id)) continue;
      try {
        await this.threads.participant(requester.scope, link.threadId, member.id);
      } catch (error) {
        if (!(error instanceof MultiplayerError)) throw error;
      }
    }
  }

  private async requesterStatus(
    scope: Authorization,
    link: ConversationBotLink,
  ): Promise<MultiplayerThreadStatus | undefined> {
    if (!link.threadId || !link.requesterId) return undefined;
    const requester = await this.tenancy.companyMember(scope, link.requesterId);
    if (!requester) return undefined;
    try {
      return (await this.threads.thread(requester.scope, link.threadId)).status;
    } catch (error) {
      if (error instanceof MultiplayerError) return undefined;
      throw error;
    }
  }

  private async botState(
    scope: Authorization,
    link: ConversationBotLink,
  ): Promise<{ bot: PeopleConversationBot; messages: PeopleConversationMessage[] } | undefined> {
    let p: Publication, bot: MultiplayerBot;
    try {
      p = await this.threads.publication(scope, link.botId);
      bot = await this.threads.dto(scope, p);
    } catch (error) {
      if (error instanceof MultiplayerError) return undefined;
      throw error;
    }
    let thread: MultiplayerThread | undefined;
    if (link.threadId && bot.access !== 'none')
      try {
        thread = await this.threads.thread(scope, link.threadId, 'conversation');
      } catch (error) {
        if (!(error instanceof MultiplayerError)) throw error;
      }
    return projectConversationThread(bot, link.threadId, thread);
  }

  private async eligibility(
    scope: Authorization,
    p: Publication,
    bot: MultiplayerBot,
    others: CompanyIdentity[],
  ): Promise<{ eligible: boolean; reason: string }> {
    if (bot.access === 'none') return { eligible: false, reason: `You can’t use ${bot.name}.` };
    const own = bot.access === 'owner';
    if (p.json.visibility === 'private')
      return { eligible: false, reason: `${bot.name} is private. Share it first.` };
    const blocked: string[] = [];
    for (const person of others) {
      let access: MultiplayerBot['access'] = 'none';
      try {
        access = await this.threads.access(person.scope, p);
      } catch (error) {
        if (!(error instanceof MultiplayerError)) throw error;
      }
      if (access === 'none') blocked.push(person.user.label);
    }
    if (blocked.length)
      return {
        eligible: false,
        reason: own
          ? `Share ${bot.name} with ${blocked.join(', ')} first.`
          : `${blocked.join(', ')} can’t use ${bot.name}.`,
      };
    return {
      eligible: true,
      reason:
        bot.access === 'request'
          ? `${bot.owner.label} approves each request.`
          : own
            ? 'Your bot'
            : `${bot.owner.label}’s bot`,
    };
  }

  private async others(scope: Authorization, row: ConversationRow): Promise<CompanyIdentity[]> {
    const people: CompanyIdentity[] = [];
    for (const id of row.member_user_ids) {
      if (id === scope.userId) continue;
      const person = await this.tenancy.companyMember(scope, id);
      if (!person) throw new MultiplayerError('A conversation member is no longer available.', 409);
      people.push(person);
    }
    return people;
  }

  private member(row: ConversationRow, scope: Authorization, actor: CompanyIdentity): boolean {
    return row.member_user_ids.includes(scope.userId) && row.company_id === actor.company.id;
  }

  /** Resolve under the caller's own SELECT policy before any owner-scope write. */
  private async visible(
    scope: Authorization,
    id: string,
    actor: CompanyIdentity,
  ): Promise<ConversationRow> {
    const row = await findConversation(this.threads.store(scope), identifierValue(id));
    if (!row || !this.member(row, scope, actor)) denied();
    return row;
  }

  private async withConversation<T>(
    scope: Authorization,
    id: string,
    fn: (store: Store, row: ConversationRow, actor: CompanyIdentity) => Promise<T>,
    broadcast = true,
  ): Promise<T> {
    const { visible, owner } = await this.threads.store(scope).transaction(async () => {
      const actor = await this.threads.identity(scope);
      const visible = await this.visible(scope, id, actor);
      const owner =
        visible.workspace_id === scope.workspaceId
          ? actor
          : await this.tenancy.companyWorkspaceOwner(scope, visible.workspace_id);
      return { visible, owner };
    });
    if (!owner || owner.company.id !== visible.company_id)
      throw new MultiplayerError(
        'This conversation is read-only because the person who started it left the company.',
        409,
      );
    const store = this.threads.store(owner.scope);
    const result = await store.transaction(async () => {
      const row = await findConversation(store, visible.id, true);
      const current = await this.threads.identity(scope);
      const currentOwner = await this.threads.identity(owner.scope);
      if (!row || !this.member(row, scope, current) || !this.member(row, owner.scope, currentOwner))
        denied();
      return fn(store, row, current);
    });
    if (broadcast)
      this.tenancy.notifyConversation(visible.member_workspace_ids, visible.company_id, {
        kind: 'conversation',
        id: visible.id,
      });
    return result;
  }

  private async previousMessage(
    store: Store,
    conversationId: string,
    userId: string,
    requestId: string,
    content: string,
    botId?: string,
  ) {
    const prior = await findConversationMessage(store, conversationId, userId, requestId);
    if (!prior) return undefined;
    if (prior.json.digest !== hash(botId ? { content, botId } : { content }))
      throw new MultiplayerError('Request ID already used.', 409);
    return prior;
  }

  private async event(
    store: Store,
    row: ConversationRow,
    actor: CompanyIdentity,
    event: NonNullable<ConversationMessageData['event']>,
    link: ConversationBotLink,
    now: number,
  ): Promise<void> {
    await insertConversationMessage(
      store,
      row,
      actor.user.id,
      `${event}:${link.botId}:${now}`,
      {
        content: '',
        author: actor.user,
        digest: hash({ event, botId: link.botId, now }),
        event,
        botId: link.botId,
        botName: link.name,
      },
      now,
    );
  }

  private touched(row: ConversationRow, userId: string, content: string, now: number) {
    return {
      ...row.json,
      lastMessage: content.slice(0, 180),
      lastAuthorId: userId,
      reads: { ...row.json.reads, [userId]: now },
    };
  }

  private summary(
    scope: Authorization,
    row: ConversationRow,
    actor: CompanyIdentity,
  ): PeopleConversationSummary {
    const updatedAt = Number(row.updated_at);
    const lastAuthor =
      row.json.members.find((member) => member.id === row.json.lastAuthorId) ?? null;
    return {
      id: row.id,
      kind: row.direct_key ? 'direct' : 'group',
      title: peopleConversationTitle(row.json.members, scope.userId, row.json.title),
      members: row.json.members,
      bots: row.json.bots.map((link) => ({
        id: link.botId,
        name: link.name,
        ...(link.avatar ? { avatar: link.avatar } : {}),
        ...(link.threadId ? { threadId: link.threadId } : {}),
      })),
      createdAt: Number(row.created_at),
      updatedAt,
      lastMessage: row.json.lastMessage ?? '',
      lastAuthor,
      unread:
        !!row.json.lastAuthorId &&
        row.json.lastAuthorId !== scope.userId &&
        (row.json.reads?.[scope.userId] ?? 0) < updatedAt,
      canSend: row.company_id === actor.company.id,
    };
  }

  // Keep the link stable across the DM and bot-owner transactions. Ordinary
  // human messages may still arrive while the thread accepts the request.
  private async serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.botActions.get(key) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.botActions.set(key, tail);
    try {
      return await next;
    } finally {
      if (this.botActions.get(key) === tail) this.botActions.delete(key);
    }
  }
}
