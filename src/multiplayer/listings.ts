import type { Authorization, BotRecord } from '../../shared/contracts/entities.ts';
import type {
  MultiplayerBot,
  MultiplayerCompany,
  MultiplayerPerson,
  MultiplayerInvitation,
} from '../../shared/contracts/multiplayer.ts';
import type { CompanyIdentity } from '../tenancy/store.ts';
import type { Store } from '../store.ts';
import type { Grant, InviteRow, Publication } from './access.ts';

type ViewerGrant = Pick<Grant, 'active' | 'access'>;

export function publicationProfile(bot: BotRecord): Publication['json']['profile'] {
  return {
    name: bot.name,
    ...(bot.avatar ? { avatar: bot.avatar } : {}),
    ...(bot.modelSelection !== undefined ? { modelSelection: bot.modelSelection } : {}),
  };
}

export function publicationAccess(
  scope: Authorization,
  p: Publication,
  grant?: ViewerGrant,
): MultiplayerBot['access'] {
  if (p.workspace_id === scope.workspaceId) return 'owner';
  if (p.json.visibility === 'private' || (grant && !grant.active)) return 'none';
  if (grant) return grant.access === 'chat' && p.json.access === 'chat' ? 'chat' : 'request';
  return p.json.visibility === 'company' ? p.json.access : 'none';
}

export function listedBot(
  p: Publication,
  owner: MultiplayerPerson,
  company: MultiplayerCompany,
  access: MultiplayerBot['access'],
  joined: boolean,
): MultiplayerBot {
  return {
    id: p.bot_id,
    ...p.json.profile,
    owner,
    company,
    visibility: p.json.visibility,
    access,
    description: p.json.description,
    policyRevision: p.revision,
    joined,
    ownerCanView: true,
    acceptsBotRequests: p.json.incoming,
  };
}

export function listedInvitation(row: InviteRow, bot: MultiplayerBot): MultiplayerInvitation {
  return {
    id: row.id,
    bot,
    ...row.json,
    status:
      row.status === 'pending' && Number(row.expires_at) <= Date.now() ? 'expired' : row.status,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

type Listing = Publication & {
  owner_id: string;
  owner_label: string;
  grant_active: boolean | null;
  grant_access: Grant['access'] | null;
};

/** Display only. The caller holds the viewer's membership and company locks.
 * The scoped SELECT applies publication RLS and verifies each owner in the
 * same statement. Commands must still authorize under their own bot locks. */
export async function visibleBots(
  store: Store,
  viewer: CompanyIdentity,
  selection: { botIds: string[] } | { query: string; ownerId?: string },
): Promise<MultiplayerBot[]> {
  const { scope, company } = viewer;
  const sidebar = 'botIds' in selection;
  const rows = await store.query<Listing>(
    `SELECT p.*,u.id AS owner_id,u.display_name AS owner_label,
            g.active AS grant_active,g.access AS grant_access
     FROM multiplayer_publications p
     JOIN tenant_company_memberships cm ON cm.workspace_id=p.workspace_id AND cm.company_id=p.company_id AND cm.active
     JOIN tenant_workspaces w ON w.id=cm.workspace_id AND w.owner_user_id=cm.user_id AND w.active
     JOIN tenant_users u ON u.id=w.owner_user_id AND u.active
     JOIN tenant_memberships m ON m.workspace_id=w.id AND m.user_id=u.id AND m.active
     LEFT JOIN multiplayer_members g ON g.bot_id=p.bot_id AND g.user_id=$1
     WHERE p.company_id=$2 AND ${
       sidebar
         ? '(p.bot_id=ANY($3::text[]) OR g.active)'
         : `p.visibility<>'private' AND ($4::text IS NULL OR u.id=$4)
          AND position(lower($3) in lower(p.json->'profile'->>'name' || ' ' || coalesce(p.json->>'description','')))>0
          ORDER BY p.json->'profile'->>'name' LIMIT 100`
     }`,
    sidebar
      ? [scope.userId, company.id, selection.botIds]
      : [scope.userId, company.id, selection.query.slice(0, 100), selection.ownerId ?? null],
  );
  return rows.map((p) => {
    const grant =
      p.grant_access === null
        ? undefined
        : { active: p.grant_active === true, access: p.grant_access };
    const access = publicationAccess(scope, p, grant);
    return listedBot(
      p,
      { id: p.owner_id, label: p.owner_label },
      company,
      access,
      access === 'owner' || !!grant?.active,
    );
  });
}
