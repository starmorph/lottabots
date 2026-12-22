import type { ArtifactRecord, Authorization } from '../../shared/contracts/entities.ts';
import type {
  MultiplayerPerson,
  MultiplayerState,
  MultiplayerThread,
  MultiplayerThreadSummary,
} from '../../shared/contracts/multiplayer.ts';
import { isDeepStrictEqual } from 'node:util';
import { listedInvitation, publicationProfile, visibleBots } from './listings.ts';
import { threadSummary, MultiplayerThreads, type ThreadRow } from './threads.ts';
import { type Publication, type InviteRow } from './access.ts';
import { denied, MultiplayerError } from './policy.ts';
import {
  modelTool,
  draftThread,
  reviewDraft,
  cancelDraft,
  uploadDraft,
  type Draft,
} from './tools.ts';
import type { RuntimeDeps, WorkspaceApp } from '../runtime-types.ts';
import type { TenancyStore } from '../tenancy/store.ts';

export class MultiplayerService extends MultiplayerThreads {
  private readonly peopleDirectory:
    | { people(scope: Authorization, query: string): Promise<MultiplayerPerson[]> }
    | undefined;
  constructor(
    tenancy: TenancyStore,
    workspace: (scope: Authorization) => Promise<WorkspaceApp>,
    peopleDirectory?: { people(scope: Authorization, query: string): Promise<MultiplayerPerson[]> },
  ) {
    super(tenancy, workspace);
    this.peopleDirectory = peopleDirectory;
  }
  private async syncOwned(scope: Authorization) {
    const store = this.store(scope);
    const snapshot = await store.transaction(async () => {
      const viewer = await this.tenancy.companyIdentity(scope);
      if (!viewer) return null;
      const owned = (await store.bots()).filter((bot) => !bot.multiplayerExecution);
      const publications = await store.query<Publication & { mirrored: boolean | null }>(
        `SELECT p.*, (o.company_id=p.company_id AND o.revision=p.revision
          AND o.outgoing=p.json->>'outgoing' AND to_jsonb(o.allowed_bot_ids)=p.json->'allowedBotIds') AS mirrored
         FROM multiplayer_publications p LEFT JOIN multiplayer_outgoing o
           ON o.bot_id=p.bot_id AND o.workspace_id=p.workspace_id
         WHERE p.workspace_id=$1`,
        [scope.workspaceId],
      );
      const byId = new Map(publications.map((p) => [p.bot_id, p]));
      const stale = owned.filter((bot) => {
        const p = byId.get(bot.id);
        return (
          !p?.mirrored ||
          p.company_id !== viewer.company.id ||
          !isDeepStrictEqual(p.json.profile, publicationProfile(bot))
        );
      });
      return { ids: owned.map((bot) => bot.id), stale: stale.map((bot) => bot.id) };
    });
    if (!snapshot) return null;
    // Keep each repair under its existing exclusive lock, outside the read transaction.
    for (const id of snapshot.stale) await this.ensureOwned(scope, id);
    return snapshot.ids;
  }
  async state(scope: Authorization): Promise<MultiplayerState> {
    const ids = await this.syncOwned(scope);
    if (!ids) return this.archiveState(scope);
    const store = this.store(scope);
    const { identity, ownedBots, joinedBots, invitations, threads, drafts } =
      await store.transaction(async () => {
        const identity = await this.identity(scope);
        const invites = await store.query<InviteRow>(
          "SELECT * FROM multiplayer_invitations WHERE user_id=$1 AND status='pending' AND expires_at>$2 ORDER BY created_at DESC LIMIT 100",
          [scope.userId, Date.now()],
        );
        const rows = await store.query<ThreadRow>(
          'SELECT * FROM multiplayer_threads ORDER BY updated_at DESC LIMIT 200',
        );
        const listings = await visibleBots(store, identity, {
          botIds: [...ids, ...invites.map((r) => r.bot_id), ...rows.map((r) => r.bot_id)],
        });
        const bots = new Map(listings.map((bot) => [bot.id, bot]));
        const ownedBots = ids.flatMap((id) => {
          const bot = bots.get(id);
          return bot?.access === 'owner' ? [bot] : [];
        });
        const joinedBots = listings.filter(
          (bot) => bot.joined && bot.access !== 'owner' && bot.access !== 'none',
        );
        const invitations = invites.flatMap((row) => {
          const bot = bots.get(row.bot_id);
          return bot ? [listedInvitation(row, bot)] : [];
        });
        const threads: MultiplayerThreadSummary[] = [];
        for (const row of rows) {
          const bot = bots.get(row.bot_id);
          if (bot) threads.push(threadSummary(scope, row, bot, true));
          else if (row.workspace_id === scope.workspaceId) {
            // An owner can retain read-only history from a former company.
            try {
              threads.push(
                await this.summary(scope, row, await this.publication(scope, row.bot_id), store),
              );
            } catch (error) {
              if (!(error instanceof MultiplayerError)) throw error;
            }
          }
        }
        const drafts = await store.query<{ id: string }>(
          "SELECT id FROM multiplayer_receipts WHERE json->>'kind'='draft' AND json->>'status' IN ('draft','sending') AND json->>'sentThreadId' IS NULL ORDER BY (json->>'createdAt')::bigint DESC LIMIT 100",
        );
        return { identity, ownedBots, joinedBots, invitations, threads, drafts };
      });
    for (const row of drafts) {
      try {
        // Sending can finish after the inbox query. Resolve the current receipt so
        // a confirmed request cannot reappear as an actionable draft.
        const thread = await this.thread(scope, row.id);
        if (!threads.some((existing) => existing.id === thread.id)) threads.push(thread);
      } catch (error) {
        if (!(error instanceof MultiplayerError)) throw error;
      }
    }
    threads.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      enabled: true,
      company: identity.company,
      currentUser: identity.user,
      ownedBots,
      joinedBots,
      invitations,
      threads,
    };
  }
  async archiveState(scope: Authorization): Promise<MultiplayerState> {
    const store = this.store(scope);
    return store.transaction(async () => {
      await this.tenancy.assertMembership(scope);
      const profile = await this.tenancy.sessionProfile(scope);
      const rows = await store.query<ThreadRow>(
        'SELECT * FROM multiplayer_threads WHERE workspace_id=$1 ORDER BY updated_at DESC LIMIT 200',
        [scope.workspaceId],
      );
      const ownedBots = [],
        threads = [];
      const seen = new Set<string>();
      for (const row of rows) {
        const p = await this.publication(scope, row.bot_id);
        if (!seen.has(p.bot_id)) {
          ownedBots.push(await this.ownerArchiveBot(scope, p));
          seen.add(p.bot_id);
        }
        threads.push(await this.summary(scope, row, p, store));
      }
      return {
        enabled: rows.length > 0,
        reason: rows.length
          ? 'Company collaboration is unavailable. Your existing guest conversations remain available to you.'
          : 'Company collaboration is available after an administrator assigns your company.',
        company: null,
        currentUser: profile.user,
        ownedBots,
        joinedBots: [],
        invitations: [],
        threads,
      };
    });
  }
  async people(scope: Authorization, query = '') {
    return {
      people: this.peopleDirectory
        ? await this.peopleDirectory.people(scope, query)
        : (await this.tenancy.companyPeople(scope, query)).map((person) => person.user),
    };
  }
  override async thread(
    scope: Authorization,
    id: string,
    view: 'thread' | 'conversation' = 'thread',
  ): Promise<MultiplayerThread> {
    if (id.startsWith('draft-')) {
      const [row] = await this.store(scope).query<{ json: Draft }>(
        "SELECT json FROM multiplayer_receipts WHERE id=$1 AND json->>'kind'='draft'",
        [id],
      );
      if (!row) denied();
      if (row.json.sentThreadId) return super.thread(scope, row.json.sentThreadId);
      return draftThread(this, scope, row.json);
    }
    return super.thread(scope, id, view);
  }
  override async artifact(
    scope: Authorization,
    id: string,
    artifactId: string,
  ): Promise<ArtifactRecord & { content: Buffer }> {
    if (!id.startsWith('draft-')) return super.artifact(scope, id, artifactId);
    await this.identity(scope);
    const [row] = await this.store(scope).query<{ json: Draft }>(
      "SELECT json FROM multiplayer_receipts WHERE id=$1 AND json->>'kind'='draft'",
      [id],
    );
    if (
      !row ||
      ![...row.json.artifactIds, ...(row.json.uploadedArtifactIds ?? [])].includes(artifactId)
    )
      denied();
    return this.store(scope).artifact(artifactId, true);
  }
  override async upload(scope: Authorization, id: string, value: unknown) {
    return id.startsWith('draft-')
      ? uploadDraft(this, scope, id, value)
      : super.upload(scope, id, value);
  }
  override async review(
    scope: Authorization,
    id: string,
    input: unknown,
  ): Promise<MultiplayerThread> {
    return id.startsWith('draft-')
      ? reviewDraft(this, scope, id, input)
      : super.review(scope, id, input);
  }
  override async cancel(
    scope: Authorization,
    id: string,
    input: unknown,
  ): Promise<MultiplayerThread> {
    return id.startsWith('draft-')
      ? cancelDraft(this, scope, id, input)
      : super.cancel(scope, id, input);
  }
  async executeTool(
    scope: Authorization,
    context: Parameters<NonNullable<RuntimeDeps['multiplayerTools']>['execute']>[0],
  ): Promise<unknown> {
    return modelTool(this, scope, context);
  }
  async sweep(targets?: Authorization[], schedule?: (id: string, at: number) => void) {
    const again: string[] = [];
    for (const scope of targets ?? (await this.tenancy.listActiveWorkspaces())) {
      try {
        const store = this.store(scope);
        const [row] = await store.query<{
          bots: boolean;
          expiry: string | null;
          outgoing: boolean;
        }>(
          `SELECT EXISTS (SELECT 1 FROM bots WHERE json->>'multiplayerExecution' IS NOT NULL
              AND json->>'deletedAt' IS NULL AND json->>'deletingAt' IS NULL) AS bots,
           (SELECT min(expires_at) FROM multiplayer_threads WHERE workspace_id=$1 AND status IN ('pending','open')) AS expiry,
           EXISTS (SELECT 1 FROM multiplayer_threads WHERE workspace_id=$1
              AND json->'sourceBot' IS NOT NULL AND status='open') AS outgoing`,
          [scope.workspaceId],
        );
        if (row.bots) await this.sweepWorkspace(scope);
        if (row.outgoing) await this.deliverResults(scope);
        if (row.expiry !== null) {
          const expiry = Number(row.expiry);
          if (expiry <= Date.now()) again.push(scope.workspaceId);
          else schedule?.(scope.workspaceId, expiry);
        }
      } catch {
        // Authorization still fails closed. Recheck unresolved work next sweep.
        again.push(scope.workspaceId);
      }
    }
    return again;
  }
  async deliverResults(ownerScope: Authorization): Promise<void> {
    const store = this.store(ownerScope);
    const threads = await store.query<ThreadRow>(
      "SELECT * FROM multiplayer_threads WHERE workspace_id=$1 AND json->'sourceBot' IS NOT NULL AND status='open' ORDER BY updated_at DESC LIMIT 200",
      [ownerScope.workspaceId],
    );
    const failures: unknown[] = [];
    for (const row of threads) {
      try {
        const requester = await this.tenancy.companyMember(ownerScope, row.requester_user_id);
        if (!requester || !row.json.sourceBot) continue;
        const sourceBot = row.json.sourceBot;
        const p = await this.publication(ownerScope, row.bot_id);
        await this.sourcePolicy(requester.scope, sourceBot.id, p);
        const finished = await store.transaction(async () => {
          await this.authorizeExecution(ownerScope, await store.bot(row.execution_bot_id));
          const results = [];
          for (const task of await store.tasks(row.execution_bot_id)) {
            if (task.status !== 'completed' || row.json.deliveredTaskIds.includes(task.id))
              continue;
            const artifacts = [];
            for (const artifact of (
              await store.query<{ json: ArtifactRecord }>(
                "SELECT json - 'publicShare' - 'objectStorage' AS json FROM artifacts WHERE json->>'taskId'=$1 AND json->>'botId'=$2 ORDER BY created_at,seq LIMIT 8",
                [task.id, row.execution_bot_id],
              )
            ).map((row) => row.json))
              artifacts.push(await store.artifact(artifact.id, true));
            const [reply] = await store.query<{ present: boolean }>(
              "SELECT EXISTS(SELECT 1 FROM chats WHERE bot_id=$1 AND json->>'taskId'=$2 AND json->>'kind'='assistant' AND json->>'streamState'='complete' AND length(trim(json->>'content'))>0) AS present",
              [row.execution_bot_id, task.id],
            );
            results.push({ task, artifacts, onboardingReply: reply?.present === true });
          }
          return results;
        });
        for (const { task, artifacts, onboardingReply } of finished) {
          const target = this.store(requester.scope);
          await target.transaction(async () => {
            await this.identity(ownerScope);
            await this.identity(requester.scope);
            for (const botId of [...new Set([sourceBot.id, row.bot_id])].sort())
              await this.lock(target, botId);
            const currentPublication = await this.publication(requester.scope, row.bot_id);
            const [currentThread] = await target.query<ThreadRow>(
              'SELECT * FROM multiplayer_threads WHERE id=$1',
              [row.id],
            );
            if (
              !currentThread ||
              currentThread.status !== 'open' ||
              Number(currentThread.expires_at) <= Date.now() ||
              currentThread.json.policyRevision !== currentPublication.revision ||
              (await this.access(requester.scope, currentPublication, target)) === 'none'
            )
              denied();
            await this.checkOutgoing(target, requester.scope, sourceBot.id, currentPublication);
            const key = `result:${row.id}:${task.id}`;
            if (
              (await target.query('SELECT id FROM multiplayer_receipts WHERE id=$1', [key])).length
            )
              return;
            const bot = await target.bot(sourceBot.id);
            if (bot.multiplayerExecution) denied();
            if (row.json.sourceTaskId) {
              const parent = await target.task(row.json.sourceTaskId);
              if (parent.botId !== sourceBot.id || parent.deletedAt) denied();
            }
            const artifactIds = [];
            for (const artifact of artifacts)
              artifactIds.push(
                (
                  await target.saveArtifact({
                    name: artifact.name,
                    mime: artifact.mime,
                    content: artifact.content,
                    botId: sourceBot.id,
                    taskId: row.json.sourceTaskId,
                  })
                ).id,
              );
            const result = {
              threadId: row.id,
              taskId: task.id,
              createdAt: task.finishedAt ?? task.createdAt,
              taskCreatedAt: task.createdAt,
              onboardingReply,
              status: task.status,
              result: String(task.result ?? '').slice(0, 40000),
              artifactIds,
            };
            await target.chat(
              sourceBot.id,
              'handoff-result',
              `${p.json.profile.name} replied to your approved company request:\n\n${result.result}`,
              { ...(row.json.sourceTaskId ? { taskId: row.json.sourceTaskId } : {}), artifactIds },
            );
            await target.query(
              'INSERT INTO multiplayer_receipts(id,workspace_id,json) VALUES($1,$2,$3)',
              [key, requester.scope.workspaceId, result],
            );
          });
          await store.transaction(async () => {
            const [fresh] = await store.query<ThreadRow>(
              'SELECT * FROM multiplayer_threads WHERE id=$1 FOR UPDATE',
              [row.id],
            );
            if (fresh && !fresh.json.deliveredTaskIds.includes(task.id))
              await store.query('UPDATE multiplayer_threads SET json=$2 WHERE id=$1', [
                row.id,
                { ...fresh.json, deliveredTaskIds: [...fresh.json.deliveredTaskIds, task.id] },
              ]);
          });
        }
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      if (failures[0] instanceof Error) throw failures[0];
      throw new Error('One or more collaboration deliveries could not be reconciled.');
    }
  }
}
