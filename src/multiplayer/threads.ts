import type { OnboardingThreadFacts } from '../onboarding/shared-events.ts';
import { randomUUID, createHash } from 'node:crypto';
import type {
  Authorization,
  BotRecord,
  ArtifactRecord,
  TaskRecord,
  ChatRecord,
} from '../../shared/contracts/entities.ts';
import type {
  MultiplayerThread,
  MultiplayerThreadStatus,
  MultiplayerMessage,
  MultiplayerArtifact,
  MultiplayerThreadSummary,
  MultiplayerBot,
  MultiplayerPerson,
} from '../../shared/contracts/multiplayer.ts';
import { record } from '../../shared/contracts/validation.ts';
import type { TenancyStore, CompanyIdentity } from '../tenancy/store.ts';
import type { Store } from '../store.ts';
import type { WorkspaceApp } from '../runtime-types.ts';
import { MultiplayerAccess, type Publication, type OutgoingAuthority } from './access.ts';
import {
  boundedText,
  denied,
  identifiers,
  identifierValue,
  MultiplayerError,
  parseArchiveInput,
} from './policy.ts';
import { parseUpload } from './uploads.ts';

export type ThreadData = {
  onboardingFacts?: OnboardingThreadFacts;
  title: string;
  requester: MultiplayerPerson;
  participants: MultiplayerPerson[];
  policyRevision: number;
  prompt: string;
  initialArtifactIds: string[];
  sourceBot?: { id: string; name: string };
  sourceTaskId?: string;
  sourceDraftId?: string;
  digest: string;
  deliveredTaskIds: string[];
  lastMessage?: string;
  /** Per-viewer sidebar archive: user ID to the time they archived the conversation. */
  archivedBy?: Record<string, number>;
};
export type ThreadRow = {
  id: string;
  workspace_id: string;
  bot_id: string;
  requester_user_id: string;
  requester_workspace_id: string;
  participant_workspace_ids: string[];
  execution_bot_id: string;
  status: MultiplayerThreadStatus;
  created_at: string;
  updated_at: string;
  expires_at: string;
  request_id: string;
  json: ThreadData;
};
export type MessageRow = {
  request_id: string;
  id: string;
  author_user_id: string;
  task_id: string | null;
  created_at: string;
  json: {
    fromConversation?: boolean;
    prompt: string;
    artifactIds: string[];
    author: MultiplayerPerson;
    digest: string;
  };
};
export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export class MultiplayerThreads extends MultiplayerAccess {
  readonly workspace: (scope: Authorization) => Promise<WorkspaceApp>;
  constructor(tenancy: TenancyStore, workspace: (scope: Authorization) => Promise<WorkspaceApp>) {
    super(tenancy);
    this.workspace = workspace;
  }
  async visibleThread(scope: Authorization, id: string): Promise<ThreadRow> {
    await this.identity(scope);
    const [row] = await this.store(scope).query<ThreadRow>(
      'SELECT * FROM multiplayer_threads WHERE id=$1',
      [id],
    );
    return row ?? denied();
  }
  async withThread<T>(
    scope: Authorization,
    id: string,
    fn: (store: Store, row: ThreadRow, p: Publication, owner: CompanyIdentity) => Promise<T>,
    exclusive = false,
  ): Promise<T> {
    const visible = await this.visibleThread(scope, id);
    return this.withBot(
      scope,
      visible.bot_id,
      async (store, p, owner) => {
        const [row] = await store.query<ThreadRow>(
          'SELECT * FROM multiplayer_threads WHERE id=$1 FOR UPDATE',
          [id],
        );
        if (!row) denied();
        const isOwner = scope.workspaceId === p.workspace_id;
        if (!isOwner) {
          if (
            row.requester_user_id !== scope.userId &&
            !row.participant_workspace_ids.includes(scope.workspaceId)
          )
            denied();
          if (
            (await this.access(scope, p, store)) === 'none' ||
            ['revoked', 'expired'].includes(row.status)
          )
            denied();
        }
        return fn(store, row, p, owner);
      },
      exclusive,
      visible.json.sourceBot ? [visible.json.sourceBot.id] : [],
    );
  }
  async summary(
    scope: Authorization,
    row: ThreadRow,
    p: Publication,
    store = this.store(scope),
  ): Promise<MultiplayerThreadSummary> {
    const company = await this.tenancy.companyIdentity(scope);
    const bot = await this.dto(scope, p, store);
    return threadSummary(scope, row, bot, company?.company.id === p.company_id);
  }
  async renderThread(
    scope: Authorization,
    store: Store,
    row: ThreadRow,
    p: Publication,
    view: 'thread' | 'conversation',
  ): Promise<MultiplayerThread> {
    const saved = await store.query<MessageRow>(
      'SELECT * FROM multiplayer_messages WHERE thread_id=$1 ORDER BY created_at,id',
      [row.id],
    );
    // The conversation has its own user rows. Never echo the assembled
    // context, even when a receipt is missing or the row has paged out.
    // Older rows predate the flag and use the original generated request ID.
    const prompts =
      view === 'thread'
        ? saved
        : saved.filter(
            (m) => !(m.json.fromConversation ?? /^pc-[0-9a-f]{40}$/u.test(m.request_id)),
          );
    const messages: MultiplayerMessage[] = prompts.map((m) => ({
      id: m.id,
      kind: 'user',
      content: m.json.prompt,
      createdAt: Number(m.created_at),
      author: m.json.author,
      artifactIds: m.json.artifactIds,
      ...(m.task_id ? { taskId: m.task_id } : {}),
    }));
    const tasks = row.execution_bot_id ? await store.tasks(row.execution_bot_id) : [];
    if (row.execution_bot_id) {
      const replies = (
        await store.query<{ json: ChatRecord }>(
          "SELECT json FROM chats WHERE bot_id=$1 AND json->>'taskId' IS NOT NULL AND json->>'kind'<>'user' ORDER BY seq",
          [row.execution_bot_id],
        )
      ).map((row) => row.json);
      for (const chat of replies) {
        if (chat.kind === 'user') continue;
        if (!chat.taskId) continue;
        messages.push({
          id: chat.id,
          kind: chat.kind === 'assistant' || chat.kind === 'bot' ? 'bot' : 'system',
          content: chat.content,
          createdAt: chat.time,
          author: null,
          artifactIds: chat.artifactIds ?? [],
          taskId: chat.taskId,
        });
      }
    }
    messages.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const artifacts = row.execution_bot_id
      ? (
          await store.query<{ json: ArtifactRecord }>(
            "SELECT json - 'publicShare' - 'objectStorage' AS json FROM artifacts WHERE json->>'botId'=$1 ORDER BY created_at,seq",
            [row.execution_bot_id],
          )
        ).map((row) => row.json)
      : [];
    return {
      ...(await this.summary(scope, row, p, store)),
      lastMessage: messages.at(-1)?.content.slice(0, 180) ?? row.json.prompt.slice(0, 180),
      updatedAt: Math.max(Number(row.updated_at), ...messages.map((m) => m.createdAt)),
      messages,
      artifacts: artifacts.map((a) => this.artifactDto(row.id, a)),
      tasks: tasks.map((t) => ({
        id: t.id,
        status: t.status,
        createdAt: t.createdAt,
        finishedAt: t.finishedAt,
        ...(t.status === 'failed'
          ? { error: 'This request could not be completed.' }
          : t.status === 'interrupted'
            ? { error: 'This request was interrupted.' }
            : t.status === 'cancelled'
              ? { error: 'This request was cancelled.' }
              : {}),
      })),
    };
  }
  async ownerThread<T>(
    scope: Authorization,
    id: string,
    read: (store: Store, row: ThreadRow, p: Publication) => Promise<T>,
  ): Promise<T | undefined> {
    const store = this.store(scope);
    return store.transaction(async () => {
      await this.tenancy.assertMembership(scope);
      const [row] = await store.query<ThreadRow>(
        'SELECT * FROM multiplayer_threads WHERE id=$1 AND workspace_id=$2',
        [id, scope.workspaceId],
      );
      if (!row) return undefined;
      await this.lock(store, row.bot_id);
      const [fresh] = await store.query<ThreadRow>(
        'SELECT * FROM multiplayer_threads WHERE id=$1 AND workspace_id=$2',
        [id, scope.workspaceId],
      );
      if (!fresh) denied();
      return read(store, fresh, await this.publication(scope, fresh.bot_id));
    });
  }
  async thread(
    scope: Authorization,
    id: string,
    view: 'thread' | 'conversation' = 'thread',
  ): Promise<MultiplayerThread> {
    const owned = await this.ownerThread(scope, id, (store, row, p) =>
      this.renderThread(scope, store, row, p, view),
    );
    if (owned) return owned;
    return this.withThread(scope, id, (store, row, p) =>
      this.renderThread(scope, store, row, p, view),
    );
  }
  /** Archiving only changes the caller's own view; every viewer who can read the thread may do it. */
  async setArchived(
    scope: Authorization,
    id: string,
    value: unknown,
  ): Promise<MultiplayerThreadSummary> {
    const { archived } = parseArchiveInput(value);
    const apply = async (store: Store, row: ThreadRow, p: Publication) => {
      // Update one key in place so concurrent thread writes cannot drop another viewer's state.
      const [saved] = await store.query<ThreadRow>(
        archived
          ? "UPDATE multiplayer_threads SET json=jsonb_set(json,'{archivedBy}',coalesce(json->'archivedBy','{}'::jsonb)||jsonb_build_object($2::text,$3::bigint)) WHERE id=$1 RETURNING *"
          : "UPDATE multiplayer_threads SET json=json #- ARRAY['archivedBy',$2::text] WHERE id=$1 RETURNING *",
        archived ? [row.id, scope.userId, Date.now()] : [row.id, scope.userId],
      );
      return this.summary(scope, saved ?? denied(), p, store);
    };
    return (await this.ownerThread(scope, id, apply)) ?? this.withThread(scope, id, apply);
  }
  artifactDto(threadId: string, a: ArtifactRecord): MultiplayerArtifact {
    return {
      id: a.id,
      name: a.name,
      mime: a.mime,
      size: a.bytes,
      url: `/api/multiplayer/threads/${encodeURIComponent(threadId)}/artifacts/${encodeURIComponent(a.id)}`,
    };
  }
  async sourcePolicy(
    scope: Authorization,
    sourceBotId: string,
    target: Publication,
  ): Promise<BotRecord> {
    const store = this.store(scope),
      source = await store.bot(sourceBotId);
    if (source.multiplayerExecution) denied();
    const publication = await this.publication(scope, sourceBotId);
    const policy = publication.json;
    if (
      policy.outgoing === 'off' ||
      (policy.outgoing === 'own' && target.workspace_id !== scope.workspaceId) ||
      (policy.outgoing === 'selected' && !policy.allowedBotIds.includes(target.bot_id))
    )
      throw new MultiplayerError('This bot is not allowed to ask that bot for help.', 403);
    if (sourceBotId === target.bot_id || !target.json.incoming)
      throw new MultiplayerError('This bot does not accept bot requests.', 403);
    return source;
  }
  async checkOutgoing(
    store: Store,
    requester: Authorization,
    sourceBotId: string,
    target: Publication,
  ): Promise<void> {
    await this.identity(requester);
    const [source] = await store.query<OutgoingAuthority>(
      'SELECT * FROM multiplayer_outgoing WHERE bot_id=$1',
      [sourceBotId],
    );
    if (
      !source ||
      source.workspace_id !== requester.workspaceId ||
      source.company_id !== target.company_id ||
      sourceBotId === target.bot_id ||
      !target.json.incoming ||
      target.json.visibility === 'private' ||
      source.outgoing === 'off' ||
      (source.outgoing === 'own' && source.workspace_id !== target.workspace_id) ||
      (source.outgoing === 'selected' && !source.allowed_bot_ids.includes(target.bot_id))
    )
      denied();
  }
  /** Called with the bot lock held. The member list comes from the locked
   * conversation, never from a browser request body. */
  private async checkConversationAccess(
    store: Store,
    p: Publication,
    scope: Authorization,
    members: readonly string[],
  ) {
    if (p.json.visibility === 'private' || !members.includes(scope.userId)) denied();
    for (const id of members) {
      const member = await this.tenancy.companyMember(scope, id);
      if (!member || (await this.access(member.scope, p, store)) === 'none')
        throw new MultiplayerError('Someone in the conversation can’t use this bot anymore.', 409);
    }
  }

  async createThread(
    scope: Authorization,
    botId: string,
    value: unknown,
    members?: readonly string[],
  ): Promise<MultiplayerThread> {
    return this.createReviewedThread(scope, botId, value, undefined, members);
  }
  async createReviewedThread(
    scope: Authorization,
    botId: string,
    value: unknown,
    origin?: { sourceTaskId: string; sourceDraftId: string },
    members?: readonly string[],
  ): Promise<MultiplayerThread> {
    const input = record(value),
      requestId = identifierValue(input.requestId, 'Request ID'),
      prompt = boundedText(input.prompt, 'Message', 8000),
      title = boundedText(input.title, 'Title', 100, true) || prompt.slice(0, 80),
      artifactIds = identifiers(input.artifactIds, 8);
    const sourceBotId =
      input.sourceBotId === undefined ? undefined : identifierValue(input.sourceBotId);
    const p = await this.publication(scope, botId),
      actor = await this.identity(scope);
    const source = sourceBotId ? await this.sourcePolicy(scope, sourceBotId, p) : undefined;
    const copies = await Promise.all(
      artifactIds.map(async (id) => {
        const artifact = await this.store(scope).artifact(id, true);
        if (artifact.botId && (await this.store(scope).bot(artifact.botId)).multiplayerExecution)
          denied();
        return artifact;
      }),
    );
    const owner = await this.owner(scope, p),
      app = await this.workspace(owner.scope);
    const hash = digest({ prompt, title, artifactIds, sourceBotId, origin });
    const id = await this.withBot(
      scope,
      botId,
      async (store, current, owner) => {
        const access = await this.access(scope, current, store);
        if (access === 'none') denied();
        if (source) await this.checkOutgoing(store, scope, source.id, current);
        const [previous] = await store.query<ThreadRow>(
          'SELECT * FROM multiplayer_threads WHERE bot_id=$1 AND requester_user_id=$2 AND request_id=$3',
          [botId, scope.userId, requestId],
        );
        if (previous) {
          if (previous.json.digest !== hash)
            throw new MultiplayerError('Request ID already used with different content.', 409);
          return previous.id;
        }
        if (members) await this.checkConversationAccess(store, current, scope, members);
        const [{ count }] = await store.query<{ count: string }>(
          "SELECT count(*) FROM multiplayer_threads WHERE bot_id=$1 AND status IN ('pending','open')",
          [botId],
        );
        if (Number(count) >= 100)
          throw new MultiplayerError(
            'This bot has reached its 100 active conversation limit.',
            409,
          );
        const id = randomUUID(),
          executionId = `mp-${randomUUID()}`,
          now = Date.now();
        const execution: BotRecord = {
          id: executionId,
          name: current.json.profile.name,
          avatar: current.json.profile.avatar,
          modelSelection: current.json.profile.modelSelection,
          role: '',
          color: 'blue',
          instructions: current.json.sharedInstructions,
          profileVersion: 1,
          paused: false,
          enabledTools: [...current.json.guestTools],
          toolPolicyVersion: 1,
          toolPolicyRevision: 1,
          multiplayerExecution: {
            threadId: id,
            sourceBotId: botId,
            requesterUserId: scope.userId,
            requesterWorkspaceId: scope.workspaceId,
          },
        };
        await store.query('INSERT INTO bots(id,json) VALUES($1,$2)', [executionId, execution]);
        const shared: string[] = [];
        for (const artifact of copies)
          shared.push(
            (
              await store.saveArtifact({
                name: artifact.name,
                mime: artifact.mime,
                content: artifact.content,
                botId: executionId,
              })
            ).id,
          );
        const data: ThreadData = {
          title,
          requester: actor.user,
          participants: [],
          policyRevision: current.revision,
          prompt,
          initialArtifactIds: shared,
          digest: hash,
          deliveredTaskIds: [],
          ...(source ? { sourceBot: { id: source.id, name: source.name } } : {}),
          ...origin,
        };
        const status = source || access === 'request' ? 'pending' : 'open';
        await store.query(
          `INSERT INTO multiplayer_threads(id,workspace_id,bot_id,requester_user_id,requester_workspace_id,execution_bot_id,status,created_at,updated_at,expires_at,request_id,json) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11)`,
          [
            id,
            owner.scope.workspaceId,
            botId,
            scope.userId,
            scope.workspaceId,
            executionId,
            status,
            now,
            now + 30 * 86400000,
            requestId,
            data,
          ],
        );
        let task: TaskRecord | undefined;
        if (status === 'open')
          task = await app.lab.submit(executionId, prompt, {
            artifactIds: shared,
            requestId: `mp:${id}:initial`,
            authorization: owner.scope,
          });
        await this.saveMessage(
          store,
          id,
          actor.user,
          requestId,
          prompt,
          shared,
          task?.id,
          !!members,
        );
        return id;
      },
      true,
      source ? [source.id] : [],
    );
    return this.thread(scope, id);
  }
  async saveMessage(
    store: Store,
    id: string,
    author: MultiplayerPerson,
    requestId: string,
    prompt: string,
    artifactIds: string[],
    taskId?: string,
    fromConversation = false,
  ): Promise<void> {
    await store.query(
      'INSERT INTO multiplayer_messages(id,workspace_id,thread_id,author_user_id,request_id,task_id,created_at,json) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        randomUUID(),
        store.workspaceId,
        id,
        author.id,
        requestId,
        taskId ?? null,
        Date.now(),
        { prompt, artifactIds, author, fromConversation, digest: digest({ prompt, artifactIds }) },
      ],
    );
  }
  async message(
    scope: Authorization,
    id: string,
    value: unknown,
    members?: readonly string[],
  ): Promise<MultiplayerThread> {
    const input = record(value),
      requestId = identifierValue(input.requestId),
      prompt = boundedText(input.prompt, 'Message', 8000),
      artifactIds = identifiers(input.artifactIds, 8);
    const visible = await this.visibleThread(scope, id),
      owner = await this.tenancy.companyWorkspaceOwner(scope, visible.workspace_id);
    if (!owner) denied();
    const app = await this.workspace(owner.scope),
      actor = await this.identity(scope);
    await this.withThread(scope, id, async (store, row, p) => {
      const [prior] = await store.query<MessageRow>(
        'SELECT * FROM multiplayer_messages WHERE thread_id=$1 AND author_user_id=$2 AND request_id=$3',
        [id, scope.userId, requestId],
      );
      if (prior) {
        if (prior.json.digest !== digest({ prompt, artifactIds }))
          throw new MultiplayerError('Request ID already used.', 409);
        return;
      }
      if (members) await this.checkConversationAccess(store, p, scope, members);
      if (!(await this.summary(scope, row, p, store)).canSend)
        throw new MultiplayerError('This conversation is not open.', 409);
      for (const artifactId of artifactIds)
        if ((await store.artifact(artifactId)).botId !== row.execution_bot_id) denied();
      const task = await app.lab.submit(row.execution_bot_id, prompt, {
        artifactIds,
        requestId: `mp:${digest({ id, userId: scope.userId, requestId })}`,
        authorization: owner.scope,
      });
      await this.saveMessage(
        store,
        id,
        actor.user,
        requestId,
        prompt,
        artifactIds,
        task.id,
        !!members,
      );
      await store.query('UPDATE multiplayer_threads SET updated_at=$2 WHERE id=$1', [
        id,
        Date.now(),
      ]);
    });
    return this.thread(scope, id);
  }
  async review(scope: Authorization, id: string, value: unknown): Promise<MultiplayerThread> {
    const input = record(value);
    identifierValue(input.requestId);
    if (input.action !== 'approve' && input.action !== 'decline')
      throw new MultiplayerError('Choose approve or decline.');
    const visible = await this.visibleThread(scope, id);
    if (visible.workspace_id !== scope.workspaceId) denied();
    const app = await this.workspace(scope);
    await this.withThread(
      scope,
      id,
      async (store, row, p) => {
        if (row.status === (input.action === 'approve' ? 'open' : 'declined')) return;
        if (
          row.status !== 'pending' ||
          Number(row.expires_at) <= Date.now() ||
          row.json.policyRevision !== p.revision
        )
          throw new MultiplayerError('This request is no longer waiting for approval.', 409);
        const requester = await this.tenancy.companyMember(scope, row.requester_user_id);
        if (!requester || (await this.access(requester.scope, p, store)) === 'none') denied();
        const status = input.action === 'approve' ? 'open' : 'declined';
        await store.query('UPDATE multiplayer_threads SET status=$2,updated_at=$3 WHERE id=$1', [
          id,
          status,
          Date.now(),
        ]);
        if (status === 'open') {
          const task = await app.lab.submit(row.execution_bot_id, row.json.prompt, {
            artifactIds: row.json.initialArtifactIds,
            requestId: `mp:${id}:initial`,
            authorization: scope,
          });
          await store.query(
            'UPDATE multiplayer_messages SET task_id=$2 WHERE thread_id=$1 AND task_id IS NULL',
            [id, task.id],
          );
        }
      },
      true,
    );
    return this.thread(scope, id);
  }
  async cancel(scope: Authorization, id: string, value: unknown): Promise<MultiplayerThread> {
    identifierValue(record(value).requestId);
    const visible = await this.visibleThread(scope, id),
      owner = await this.tenancy.companyWorkspaceOwner(scope, visible.workspace_id);
    if (!owner) denied();
    await this.withThread(
      scope,
      id,
      async (store, row) => {
        if (scope.workspaceId !== row.workspace_id && scope.userId !== row.requester_user_id)
          denied();
        if (['pending', 'open'].includes(row.status))
          await store.query(
            "UPDATE multiplayer_threads SET status='closed',updated_at=$2 WHERE id=$1",
            [id, Date.now()],
          );
      },
      true,
    );
    await this.haltExecution(owner.scope, visible.execution_bot_id);
    return this.thread(scope, id);
  }
  async participant(
    scope: Authorization,
    id: string,
    userId: string,
    remove = false,
  ): Promise<MultiplayerThread> {
    const person = await this.tenancy.companyMember(scope, identifierValue(userId));
    if (!person && !remove) denied();
    await this.withThread(
      scope,
      id,
      async (store, row, p, owner) => {
        if (!(await this.summary(scope, row, p, store)).canManageParticipants) denied();
        if (userId === row.requester_user_id || userId === owner.user.id)
          throw new MultiplayerError(
            'The requester and bot owner always belong to the conversation.',
          );
        if (person) await this.identity(person.scope);
        if (!remove && (!person || (await this.access(person.scope, p, store)) === 'none'))
          throw new MultiplayerError(
            'Invite this person to the bot before adding them to this conversation.',
          );
        const previousIndex = row.json.participants.findIndex((person) => person.id === userId);
        const participantWorkspace =
          person?.scope.workspaceId ?? row.participant_workspace_ids[previousIndex];
        const participants = row.json.participants.filter((person) => person.id !== userId),
          workspaces = row.participant_workspace_ids.filter((id) => id !== participantWorkspace);
        if (!remove && person) {
          if (participants.length >= 20)
            throw new MultiplayerError('A conversation supports up to 20 additional people.');
          participants.push(person.user);
          workspaces.push(person.scope.workspaceId);
        }
        await store.query(
          'UPDATE multiplayer_threads SET participant_workspace_ids=$2,json=$3,updated_at=$4 WHERE id=$1',
          [
            id,
            workspaces,
            {
              ...row.json,
              participants,
              ...(!remove && previousIndex < 0
                ? {
                    onboardingFacts: {
                      ...row.json.onboardingFacts,
                      participantAdds: [
                        ...(row.json.onboardingFacts?.participantAdds ?? []).filter(
                          (item) => item.userId !== scope.userId,
                        ),
                        { at: Date.now(), userId: scope.userId, workspaceId: scope.workspaceId },
                      ].slice(-2),
                    },
                  }
                : {}),
            },
            Date.now(),
          ],
        );
      },
      true,
    );
    return this.thread(scope, id);
  }
  async upload(scope: Authorization, id: string, value: unknown): Promise<MultiplayerArtifact> {
    const { requestId, name, mime, base64, content } = parseUpload(value);
    return this.withThread(scope, id, async (store, row, p) => {
      if (!(await this.summary(scope, row, p, store)).canSend) denied();
      const key = `upload:${id}:${scope.userId}:${requestId}`,
        hash = digest({ name, mime, base64 });
      const [prior] = await store.query<{ json: { digest: string; artifactId: string } }>(
        'SELECT json FROM multiplayer_receipts WHERE id=$1',
        [key],
      );
      if (prior) {
        if (prior.json.digest !== hash) throw new MultiplayerError('Upload ID already used.', 409);
        return this.artifactDto(id, await store.artifact(prior.json.artifactId));
      }
      const artifact = await store.saveArtifact({
        name,
        mime,
        content,
        botId: row.execution_bot_id,
      });
      await store.query('INSERT INTO multiplayer_receipts(id,workspace_id,json) VALUES($1,$2,$3)', [
        key,
        row.workspace_id,
        { digest: hash, artifactId: artifact.id },
      ]);
      return this.artifactDto(id, artifact);
    });
  }
  async artifact(
    scope: Authorization,
    id: string,
    artifactId: string,
  ): Promise<ArtifactRecord & { content: Buffer }> {
    const owned = await this.ownerThread(scope, id, async (store, row) => {
      const artifact = await store.artifact(artifactId, true);
      if (artifact.botId !== row.execution_bot_id) denied();
      return artifact;
    });
    if (owned) return owned;
    return this.withThread(scope, id, async (store, row) => {
      const artifact = await store.artifact(artifactId, true);
      if (artifact.botId !== row.execution_bot_id) denied();
      return artifact;
    });
  }
  async authorizeExecution(
    ownerScope: Authorization,
    bot: BotRecord,
    task?: TaskRecord,
  ): Promise<void> {
    const marker = bot.multiplayerExecution;
    if (!marker) return;
    const store = this.store(ownerScope);
    await this.identity(ownerScope);
    const [before] = await store.query<ThreadRow>('SELECT * FROM multiplayer_threads WHERE id=$1', [
      marker.threadId,
    ]);
    if (!before) denied();
    for (const id of [
      ...new Set([before.bot_id, ...(before.json.sourceBot ? [before.json.sourceBot.id] : [])]),
    ].sort())
      await this.lock(store, id);
    const [row] = await store.query<ThreadRow>('SELECT * FROM multiplayer_threads WHERE id=$1', [
      marker.threadId,
    ]);
    if (
      !row ||
      row.bot_id !== before.bot_id ||
      row.json.sourceBot?.id !== before.json.sourceBot?.id ||
      row.execution_bot_id !== bot.id ||
      row.bot_id !== marker.sourceBotId ||
      row.requester_user_id !== marker.requesterUserId ||
      row.requester_workspace_id !== marker.requesterWorkspaceId ||
      row.status !== 'open' ||
      Number(row.expires_at) <= Date.now()
    )
      denied();
    const p = await this.publication(ownerScope, row.bot_id);
    const original = await store.bot(row.bot_id);
    if (original.multiplayerExecution || row.json.policyRevision !== p.revision) denied();
    const requester = await this.tenancy.companyMember(ownerScope, row.requester_user_id);
    if (!requester || requester.scope.workspaceId !== row.requester_workspace_id) denied();
    await this.identity(requester.scope);
    if ((await this.access(requester.scope, p, store)) === 'none') denied();
    if (row.json.sourceBot)
      await this.checkOutgoing(store, requester.scope, row.json.sourceBot.id, p);
    if (task) {
      const [message] = await store.query<MessageRow>(
        'SELECT * FROM multiplayer_messages WHERE thread_id=$1 AND task_id=$2',
        [row.id, task.id],
      );
      if (!message) denied();
      const author = await this.tenancy.companyMember(ownerScope, message.author_user_id);
      if (!author) denied();
      await this.identity(author.scope);
      if (
        author.scope.workspaceId !== row.workspace_id &&
        author.scope.userId !== row.requester_user_id &&
        !row.participant_workspace_ids.includes(author.scope.workspaceId)
      )
        denied();
      if ((await this.access(author.scope, p, store)) === 'none') denied();
    }
  }
  async haltExecution(scope: Authorization, botId: string): Promise<void> {
    const app = await this.workspace(scope),
      store = this.store(scope);
    await app.lab.pause(botId, 'This shared conversation is closed or access was revoked.');
    await store.transaction(async () => {
      for (const task of await store.tasks(botId))
        if (task.status === 'queued')
          await store.saveTask({
            ...task,
            status: 'cancelled',
            finishedAt: Date.now(),
            cancelReason: 'Shared conversation is closed or access was revoked.',
          });
    });
    for (const session of app.lab.sessions.values())
      if (session.botId === botId && !['stopped', 'cleanup-needed'].includes(session.status))
        await app.lab.stop(session, false);
  }
  async sweepWorkspace(scope: Authorization): Promise<void> {
    const store = this.store(scope);
    // Closed conversations keep their execution bot for history. Once paused,
    // only a new message, pending task or remaining session needs attention.
    // Missing threads always go through orphan cleanup.
    const bots = await store.query<{ json: BotRecord; settled: boolean | null }>(
      `SELECT b.json,
          (b.json->>'paused'='true' AND t.status IN ('closed','declined','revoked','expired')
           AND NOT EXISTS (SELECT 1 FROM tasks WHERE bot_id=b.id
             AND json->>'status' IN ('queued','dispatching','running'))
           AND coalesce((SELECT (json->>'time')::bigint FROM chats WHERE bot_id=b.id
                         ORDER BY seq DESC LIMIT 1),0) <= t.updated_at) AS settled
       FROM bots b LEFT JOIN multiplayer_threads t
         ON t.workspace_id=b.workspace_id AND t.execution_bot_id=b.id
       WHERE b.json->>'multiplayerExecution' IS NOT NULL AND b.json->>'deletedAt' IS NULL
         AND b.json->>'deletingAt' IS NULL ORDER BY b.seq`,
    );
    for (const { json: bot, settled } of bots) {
      if (settled) {
        const { lab } = await this.workspace(scope);
        if (
          ![...lab.sessions.values()].some(
            (session) => session.botId === bot.id && !session.stopped,
          )
        )
          continue;
      }
      await store.transaction(async () => {
        const [row] = await store.query<ThreadRow>(
          'SELECT * FROM multiplayer_threads WHERE execution_bot_id=$1 FOR UPDATE',
          [bot.id],
        );
        const [last] = await store.query<{ json: ChatRecord }>(
          'SELECT json FROM chats WHERE bot_id=$1 ORDER BY seq DESC LIMIT 1',
          [bot.id],
        );
        if (row && last && last.json.time > Number(row.updated_at))
          await store.query('UPDATE multiplayer_threads SET json=$2,updated_at=$3 WHERE id=$1', [
            row.id,
            { ...row.json, lastMessage: last.json.content.slice(0, 180) },
            last.json.time,
          ]);
      });
      const cleanup = await store.transaction(async () => {
        try {
          await this.authorizeExecution(scope, bot);
          return { halt: false, orphan: false };
        } catch (error) {
          if (!(error instanceof MultiplayerError)) throw error;
          const [row] = await store.query<ThreadRow>(
            'SELECT * FROM multiplayer_threads WHERE execution_bot_id=$1 FOR UPDATE',
            [bot.id],
          );
          if (row && row.status === 'pending' && Number(row.expires_at) > Date.now())
            return { halt: false, orphan: false };
          if (row && ['pending', 'open'].includes(row.status))
            await store.query(
              'UPDATE multiplayer_threads SET status=$2,updated_at=$3 WHERE id=$1',
              [row.id, Number(row.expires_at) <= Date.now() ? 'expired' : 'revoked', Date.now()],
            );
          return { halt: true, orphan: !row };
        }
      });
      if (cleanup.halt) await this.haltExecution(scope, bot.id);
      if (cleanup.orphan) {
        const app = await this.workspace(scope);
        await app.lab.deleteBot(bot.id);
      }
    }
  }
}

export function threadSummary(
  scope: Authorization,
  row: ThreadRow,
  bot: MultiplayerBot,
  currentCompany: boolean,
): MultiplayerThreadSummary {
  const owner = scope.workspaceId === row.workspace_id;
  const available =
    currentCompany &&
    row.status === 'open' &&
    Number(row.expires_at) > Date.now() &&
    bot.policyRevision === row.json.policyRevision;
  const requester = row.requester_user_id === scope.userId;
  return {
    id: row.id,
    bot,
    title: row.json.title,
    requester: row.json.requester,
    participants: row.json.participants,
    sourceBot: row.json.sourceBot,
    status:
      Number(row.expires_at) <= Date.now() && ['pending', 'open'].includes(row.status)
        ? 'expired'
        : row.status,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: Number(row.expires_at),
    lastMessage: row.json.lastMessage ?? row.json.prompt.slice(0, 180),
    ownerCanView: true,
    canApprove:
      currentCompany && owner && row.status === 'pending' && Number(row.expires_at) > Date.now(),
    canSend:
      available &&
      (owner ||
        (!row.json.sourceBot &&
          bot.access === 'chat' &&
          (requester || row.participant_workspace_ids.includes(scope.workspaceId)))),
    canCancel: currentCompany && (owner || requester) && ['pending', 'open'].includes(row.status),
    canManageParticipants: available && (owner || (requester && bot.access !== 'none')),
    archived: row.json.archivedBy?.[scope.userId] !== undefined,
  };
}
