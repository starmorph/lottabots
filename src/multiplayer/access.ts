import {
  listedBot,
  listedInvitation,
  publicationAccess,
  publicationProfile,
  visibleBots,
} from './listings.ts';
import { isDeepStrictEqual } from 'node:util';
import type { Authorization, BotRecord } from '../../shared/contracts/entities.ts';
import type {
  MultiplayerBot,
  MultiplayerBotSettings,
  MultiplayerInvitation,
  MultiplayerPolicy,
} from '../../shared/contracts/multiplayer.ts';
import type { TenancyStore, CompanyIdentity } from '../tenancy/store.ts';
import type { Store } from '../store.ts';
import { randomUUID } from 'node:crypto';
import { record } from '../../shared/contracts/validation.ts';
import {
  defaultPolicy,
  denied,
  identifierValue,
  MultiplayerError,
  parsePolicyInput,
} from './policy.ts';

export type Publication = {
  bot_id: string;
  workspace_id: string;
  company_id: string;
  revision: number;
  json: MultiplayerPolicy & { profile: Pick<BotRecord, 'name' | 'avatar' | 'modelSelection'> };
};
export type OutgoingAuthority = {
  bot_id: string;
  workspace_id: string;
  company_id: string;
  revision: number;
  outgoing: MultiplayerPolicy['outgoing'];
  allowed_bot_ids: string[];
};
export type Grant = {
  user_id: string;
  user_workspace_id: string;
  access: 'chat' | 'request';
  active: boolean;
  joined_at: string;
};
export type InviteRow = {
  id: string;
  workspace_id: string;
  bot_id: string;
  user_id: string;
  status: MultiplayerInvitation['status'];
  created_at: string;
  expires_at: string;
  json: {
    access: 'chat' | 'request';
    invitee: MultiplayerInvitation['invitee'];
    invitedBy: MultiplayerInvitation['invitedBy'];
  };
};
export class MultiplayerAccess {
  readonly tenancy: TenancyStore;
  constructor(tenancy: TenancyStore) {
    this.tenancy = tenancy;
  }
  store(scope: Authorization): Store {
    return this.tenancy.scopedStore(scope.workspaceId);
  }
  async identity(scope: Authorization): Promise<CompanyIdentity> {
    return (await this.tenancy.companyIdentity(scope)) ?? denied();
  }
  async lock(store: Store, botId: string, exclusive = false): Promise<void> {
    await store.query(
      `SELECT pg_advisory_xact_lock${exclusive ? '' : '_shared'}(hashtextextended($1,0))`,
      [`multiplayer-bot:${botId}`],
    );
  }
  async publication(scope: Authorization, botId: string): Promise<Publication> {
    const [row] = await this.store(scope).query<Publication>(
      'SELECT * FROM multiplayer_publications WHERE bot_id=$1',
      [botId],
    );
    return row ?? denied();
  }
  async ensureOwned(scope: Authorization, botId: string): Promise<Publication> {
    const store = this.store(scope);
    return store.transaction(async () => {
      const identity = await this.identity(scope);
      const [owned] = await store.query<{ json: BotRecord }>(
        "SELECT json FROM bots WHERE id=$1 AND json->>'deletedAt' IS NULL AND json->>'deletingAt' IS NULL",
        [botId],
      );
      const bot = owned?.json;
      if (!bot || bot.multiplayerExecution) denied();
      await this.lock(store, botId, true);
      await store.query(
        `INSERT INTO multiplayer_publications(bot_id,workspace_id,company_id,revision,json) VALUES($1,$2,$3,1,$4) ON CONFLICT(bot_id) DO NOTHING`,
        [
          botId,
          scope.workspaceId,
          identity.company.id,
          {
            ...defaultPolicy(),
            profile: publicationProfile(bot),
          },
        ],
      );
      let publication = await this.publication(scope, botId);
      if (publication.workspace_id !== scope.workspaceId) denied();
      const profile = publicationProfile(bot);
      if (publication.company_id !== identity.company.id) {
        // Company administrator reassignment already revokes every old grant and
        // thread. Republish only from that sealed state, with private defaults.
        const [unsafe] = await store.query<{ present: boolean }>(
          `SELECT EXISTS(
          SELECT 1 FROM multiplayer_members WHERE bot_id=$1 AND active
          UNION ALL SELECT 1 FROM multiplayer_invitations WHERE bot_id=$1 AND status='pending'
          UNION ALL SELECT 1 FROM multiplayer_threads WHERE bot_id=$1 AND status IN ('pending','open')) AS present`,
          [botId],
        );
        if (publication.json.visibility !== 'private' || unsafe.present) denied();
        const [updated] = await store.query<Publication>(
          'UPDATE multiplayer_publications SET company_id=$2,revision=revision+1,json=$3 WHERE bot_id=$1 RETURNING *',
          [botId, identity.company.id, { ...defaultPolicy(), profile }],
        );
        publication = updated;
      } else if (!isDeepStrictEqual(publication.json.profile, profile)) {
        const [updated] = await store.query<Publication>(
          'UPDATE multiplayer_publications SET json=$2 WHERE bot_id=$1 RETURNING *',
          [botId, { ...publication.json, profile }],
        );
        publication = updated;
      }
      await this.mirrorOutgoing(store, publication);
      return publication;
    });
  }
  async mirrorOutgoing(store: Store, p: Publication): Promise<void> {
    await store.query(
      `INSERT INTO multiplayer_outgoing(bot_id,workspace_id,company_id,revision,outgoing,allowed_bot_ids)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(bot_id) DO UPDATE SET company_id=excluded.company_id,revision=excluded.revision,outgoing=excluded.outgoing,allowed_bot_ids=excluded.allowed_bot_ids`,
      [p.bot_id, p.workspace_id, p.company_id, p.revision, p.json.outgoing, p.json.allowedBotIds],
    );
  }
  async owner(scope: Authorization, publication: Publication): Promise<CompanyIdentity> {
    const owner = await this.tenancy.companyWorkspaceOwner(scope, publication.workspace_id);
    if (!owner || owner.company.id !== publication.company_id) denied();
    return owner;
  }
  async grant(store: Store, botId: string, userId: string): Promise<Grant | undefined> {
    return (
      await store.query<Grant>('SELECT * FROM multiplayer_members WHERE bot_id=$1 AND user_id=$2', [
        botId,
        userId,
      ])
    )[0];
  }
  async access(
    scope: Authorization,
    p: Publication,
    store = this.store(scope),
  ): Promise<MultiplayerBot['access']> {
    const identity = await this.identity(scope);
    if (identity.company.id !== p.company_id) denied();
    await this.owner(scope, p);
    const grant =
      p.workspace_id === scope.workspaceId || p.json.visibility === 'private'
        ? undefined
        : await this.grant(store, p.bot_id, scope.userId);
    return publicationAccess(scope, p, grant);
  }
  /** Personal owners retain read-only history when their company access ends. */
  async ownerArchiveBot(scope: Authorization, p: Publication): Promise<MultiplayerBot> {
    if (p.workspace_id !== scope.workspaceId) denied();
    const store = this.store(scope);
    return store.transaction(async () => {
      await this.tenancy.assertMembership(scope);
      const profile = await this.tenancy.sessionProfile(scope);
      const [company] = await store.query<{ id: string; name: string }>(
        'SELECT id,name FROM tenant_companies WHERE id=$1',
        [p.company_id],
      );
      if (!company) denied();
      return {
        id: p.bot_id,
        ...p.json.profile,
        owner: profile.user,
        company,
        visibility: p.json.visibility,
        access: 'owner',
        description: p.json.description,
        policyRevision: p.revision,
        joined: true,
        ownerCanView: true,
        acceptsBotRequests: false,
      };
    });
  }
  async dto(
    scope: Authorization,
    p: Publication,
    store = this.store(scope),
  ): Promise<MultiplayerBot> {
    if (p.workspace_id === scope.workspaceId) {
      const identity = await this.tenancy.companyIdentity(scope);
      if (!identity || identity.company.id !== p.company_id) return this.ownerArchiveBot(scope, p);
    }
    const owner = await this.owner(scope, p);
    const grant = await this.grant(store, p.bot_id, scope.userId);
    return listedBot(
      p,
      owner.user,
      owner.company,
      await this.access(scope, p, store),
      p.workspace_id === scope.workspaceId || !!grant?.active,
    );
  }
  /** Resolve under the viewer's SELECT policy before entering the owner's write scope. */
  async withBot<T>(
    scope: Authorization,
    botId: string,
    fn: (store: Store, p: Publication, owner: CompanyIdentity) => Promise<T>,
    exclusive = false,
    additionalBotLocks: string[] = [],
  ): Promise<T> {
    const visible = await this.publication(scope, botId);
    const owner = await this.owner(scope, visible);
    const store = this.store(owner.scope);
    return store.transaction(async () => {
      await this.identity(scope);
      await this.identity(owner.scope);
      for (const id of [...new Set([botId, ...additionalBotLocks])].sort())
        await this.lock(store, id, id === botId && exclusive);
      const p = await this.publication(owner.scope, botId);
      const source = await store.bot(botId);
      if (source.multiplayerExecution || p.company_id !== owner.company.id) denied();
      // Foreign SELECT visibility was checked above; repeat grant/policy checks in this locked transaction.
      return fn(store, p, owner);
    });
  }
  async settings(scope: Authorization, botId: string): Promise<MultiplayerBotSettings> {
    const p = await this.ensureOwned(scope, botId);
    const store = this.store(scope);
    const members = await store.query<Grant>(
      'SELECT * FROM multiplayer_members WHERE bot_id=$1 AND active ORDER BY joined_at',
      [botId],
    );
    const people = await this.tenancy.companyPeople(scope);
    const invitations = await store.query<InviteRow>(
      'SELECT * FROM multiplayer_invitations WHERE bot_id=$1 ORDER BY created_at DESC LIMIT 100',
      [botId],
    );
    const { profile: _profile, ...policy } = p.json;
    return {
      bot: await this.dto(scope, p),
      policy,
      members: members.flatMap((member) => {
        const person = people.find((person) => person.user.id === member.user_id);
        return person
          ? [{ user: person.user, access: member.access, joinedAt: Number(member.joined_at) }]
          : [];
      }),
      invitations: await Promise.all(invitations.map((row) => this.inviteDto(scope, row, p))),
    };
  }
  async policy(
    scope: Authorization,
    botId: string,
    input: unknown,
  ): Promise<MultiplayerBotSettings> {
    const parsed = parsePolicyInput(input);
    await this.ensureOwned(scope, botId);
    await this.withBot(
      scope,
      botId,
      async (store, p) => {
        if (p.workspace_id !== scope.workspaceId) denied();
        if (p.revision !== parsed.expectedRevision)
          throw new MultiplayerError('Settings changed. Refresh and try again.', 409);
        const { profile: _profile, ...previousPolicy } = p.json;
        if (isDeepStrictEqual(previousPolicy, parsed.policy)) return;
        const bot = await store.bot(botId);
        await store.query(
          'UPDATE multiplayer_publications SET revision=revision+1,json=$2 WHERE bot_id=$1',
          [
            botId,
            {
              ...parsed.policy,
              profile: publicationProfile(bot),
            },
          ],
        );
        await this.mirrorOutgoing(store, await this.publication(scope, botId));
        // A policy change cannot silently expand an existing guest execution's authority.
        await store.query(
          "UPDATE multiplayer_threads SET status='revoked',updated_at=$2 WHERE bot_id=$1 AND status IN ('pending','open')",
          [botId, Date.now()],
        );
      },
      true,
    );
    return this.settings(scope, botId);
  }
  async directory(
    scope: Authorization,
    query = '',
    ownerId?: string,
  ): Promise<{ bots: MultiplayerBot[] }> {
    const store = this.store(scope);
    return store.transaction(async () => {
      const viewer = await this.identity(scope);
      const bots = await visibleBots(store, viewer, {
        query,
        ownerId: ownerId === undefined ? undefined : identifierValue(ownerId),
      });
      return { bots: bots.filter((bot) => bot.access !== 'none') };
    });
  }
  async inviteDto(
    scope: Authorization,
    row: InviteRow,
    publication?: Publication,
    store = this.store(scope),
  ): Promise<MultiplayerInvitation> {
    return listedInvitation(
      row,
      await this.dto(scope, publication ?? (await this.publication(scope, row.bot_id)), store),
    );
  }
  async invite(
    scope: Authorization,
    botId: string,
    value: unknown,
  ): Promise<MultiplayerInvitation> {
    const input = record(value),
      userId = identifierValue(input.userId),
      requestId = identifierValue(input.requestId);
    if (input.access !== 'chat' && input.access !== 'request')
      throw new MultiplayerError('Choose chat or request access.');
    const access = input.access;
    const person = await this.tenancy.companyMember(scope, userId);
    if (!person || userId === scope.userId) denied();
    await this.ensureOwned(scope, botId);
    return this.withBot(
      scope,
      botId,
      async (store, p, owner) => {
        if (owner.scope.userId !== scope.userId || p.json.visibility === 'private') denied();
        await this.identity(person.scope);
        const [previous] = await store.query<InviteRow>(
          'SELECT * FROM multiplayer_invitations WHERE request_id=$1',
          [requestId],
        );
        if (previous) {
          if (
            previous.bot_id !== botId ||
            previous.user_id !== userId ||
            previous.json.access !== access
          )
            throw new MultiplayerError('Request ID already used.', 409);
          return this.inviteDto(scope, previous, p, store);
        }
        const now = Date.now();
        const [row] = await store.query<InviteRow>(
          `INSERT INTO multiplayer_invitations(id,workspace_id,bot_id,user_id,user_workspace_id,status,created_at,expires_at,request_id,json) VALUES($1,$2,$3,$4,$5,'pending',$6,$7,$8,$9) RETURNING *`,
          [
            randomUUID(),
            scope.workspaceId,
            botId,
            userId,
            person.scope.workspaceId,
            now,
            now + 7 * 86400000,
            requestId,
            { access, invitee: person.user, invitedBy: owner.user },
          ],
        );
        return this.inviteDto(scope, row, p, store);
      },
      true,
    );
  }
  async respond(scope: Authorization, id: string, action: unknown): Promise<MultiplayerInvitation> {
    if (action !== 'accept' && action !== 'decline')
      throw new MultiplayerError('Choose accept or decline.');
    const [visible] = await this.store(scope).query<InviteRow>(
      'SELECT * FROM multiplayer_invitations WHERE id=$1',
      [id],
    );
    if (!visible || visible.user_id !== scope.userId) denied();
    return this.withBot(
      scope,
      visible.bot_id,
      async (store, p) => {
        const [row] = await store.query<InviteRow>(
          'SELECT * FROM multiplayer_invitations WHERE id=$1 FOR UPDATE',
          [id],
        );
        if (!row || row.user_id !== scope.userId) denied();
        const wanted = action === 'accept' ? 'accepted' : 'declined';
        if (row.status === wanted) return this.inviteDto(scope, row, p, store);
        if (
          row.status !== 'pending' ||
          Number(row.expires_at) <= Date.now() ||
          p.json.visibility === 'private'
        )
          throw new MultiplayerError('Invitation is no longer available.', 409);
        await store.query('UPDATE multiplayer_invitations SET status=$2 WHERE id=$1', [id, wanted]);
        if (action === 'accept')
          await store.query(
            `INSERT INTO multiplayer_members(bot_id,workspace_id,user_id,user_workspace_id,access,joined_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(bot_id,user_id) DO UPDATE SET active=true,version=multiplayer_members.version+1,access=excluded.access`,
            [
              p.bot_id,
              p.workspace_id,
              scope.userId,
              scope.workspaceId,
              row.json.access,
              Date.now(),
            ],
          );
        return this.inviteDto(scope, { ...row, status: wanted }, p, store);
      },
      true,
    );
  }
  async join(scope: Authorization, botId: string): Promise<MultiplayerBot> {
    await this.withBot(
      scope,
      botId,
      async (store, p) => {
        if (p.workspace_id === scope.workspaceId) return;
        if (p.json.visibility !== 'company' || (await this.access(scope, p, store)) === 'none')
          denied();
        await store.query(
          `INSERT INTO multiplayer_members(bot_id,workspace_id,user_id,user_workspace_id,access,joined_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(bot_id,user_id) DO NOTHING`,
          [botId, p.workspace_id, scope.userId, scope.workspaceId, p.json.access, Date.now()],
        );
      },
      true,
    );
    return this.dto(scope, await this.publication(scope, botId));
  }
  async revoke(
    scope: Authorization,
    botId: string,
    userId: string,
    leave = false,
  ): Promise<{ ok: true }> {
    await this.withBot(
      scope,
      botId,
      async (store, p) => {
        if (leave ? userId !== scope.userId : p.workspace_id !== scope.workspaceId) denied();
        const person = await this.tenancy.companyMember(scope, userId);
        if (!person || person.scope.workspaceId === p.workspace_id) denied();
        if (leave)
          await store.query('DELETE FROM multiplayer_members WHERE bot_id=$1 AND user_id=$2', [
            botId,
            userId,
          ]);
        else
          await store.query(
            `INSERT INTO multiplayer_members(bot_id,workspace_id,user_id,user_workspace_id,access,active,joined_at) VALUES($1,$2,$3,$4,'request',false,$5) ON CONFLICT(bot_id,user_id) DO UPDATE SET active=false,version=multiplayer_members.version+1`,
            [botId, p.workspace_id, userId, person.scope.workspaceId, Date.now()],
          );
        await store.query(
          "UPDATE multiplayer_invitations SET status='revoked' WHERE bot_id=$1 AND user_id=$2 AND status='pending'",
          [botId, userId],
        );
        await store.query(
          "UPDATE multiplayer_threads SET status='revoked',updated_at=$3 WHERE bot_id=$1 AND requester_user_id=$2 AND status IN ('pending','open')",
          [botId, userId, Date.now()],
        );
        await store.query(
          'UPDATE multiplayer_threads SET participant_workspace_ids=array_remove(participant_workspace_ids,$2) WHERE bot_id=$1',
          [botId, person.scope.workspaceId],
        );
      },
      true,
    );
    return { ok: true };
  }
  async revokeInvitation(scope: Authorization, id: string): Promise<{ ok: true }> {
    const [row] = await this.store(scope).query<InviteRow>(
      'SELECT * FROM multiplayer_invitations WHERE id=$1',
      [id],
    );
    if (!row || row.workspace_id !== scope.workspaceId) denied();
    await this.withBot(
      scope,
      row.bot_id,
      async (store, p) => {
        if (p.workspace_id !== scope.workspaceId) denied();
        const [current] = await store.query<InviteRow>(
          'SELECT * FROM multiplayer_invitations WHERE id=$1',
          [id],
        );
        if (!current || current.workspace_id !== scope.workspaceId) denied();
        if (current.status === 'revoked') return;
        if (current.status !== 'pending')
          throw new MultiplayerError('Only a pending invitation can be withdrawn.', 409);
        await store.query("UPDATE multiplayer_invitations SET status='revoked' WHERE id=$1", [id]);
      },
      true,
    );
    return { ok: true };
  }
}
