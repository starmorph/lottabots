import { membershipChannel } from './activity.ts';
import type { Client } from 'pg';
import { adminConnection, inSchema } from './schema.ts';

type CompanyMember = { schema?: string; userId: string; workspaceId: string };

async function maintenance<T>(
  url: string,
  member: CompanyMember,
  fn: (client: Client) => Promise<T>,
) {
  if (!member.userId || !member.workspaceId) throw new Error('Explicit company member required');
  const client = await adminConnection(url, member.schema ?? 'public');
  try {
    await client.query('BEGIN');
    await inSchema(client, member.schema ?? 'public');
    const schema = await client.query<{ version: number }>(
      'SELECT version FROM tenant_schema WHERE id=1',
    );
    if (schema.rows[0]?.version !== 20)
      throw new Error('Company membership requires schema version 20');
    // Company changes leave the personal workspace membership unchanged. Holding
    // this fence waits for admitted collaboration effects and blocks new ones.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `multiplayer-company:${member.userId}`,
    ]);
    const owner = await client.query(
      'SELECT 1 FROM tenant_workspaces WHERE id=$1 AND owner_user_id=$2',
      [member.workspaceId, member.userId],
    );
    if (owner.rowCount !== 1) throw new Error('Workspace owner does not match');
    const result = await fn(client);
    await client.query("SELECT pg_notify($1,'')", [membershipChannel(member.schema ?? 'public')]);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function revokeCollaboration(client: Client, member: CompanyMember) {
  const now = Date.now();
  // Stop both work requested by this member and work served by their bots.
  // Captured results remain durable; no external action or cleanup is retried.
  const threads = (
    await client.query<{ execution_bot_id: string | null }>(
      `UPDATE multiplayer_threads SET status='revoked',updated_at=$3
      WHERE workspace_id=$1 OR requester_user_id=$2 RETURNING execution_bot_id`,
      [member.workspaceId, member.userId, now],
    )
  ).rows;
  const bots = threads.map((row) => row.execution_bot_id).filter((id): id is string => !!id);
  if (bots.length) {
    await client.query(
      `UPDATE bots SET json=json||'{"paused":true}'::jsonb WHERE id=ANY($1::text[])`,
      [bots],
    );
    await client.query(
      `UPDATE tasks SET json=json||jsonb_build_object('status','interrupted','result','Company collaboration access was revoked.','attemptId',null,'executionId',null,'finishedAt',$2::bigint)
      WHERE bot_id=ANY($1::text[]) AND json->>'status' IN ('queued','dispatching','running')`,
      [bots, now],
    );
  }
  await client.query(
    "UPDATE multiplayer_outgoing SET outgoing='off',revision=revision+1 WHERE workspace_id=$1",
    [member.workspaceId],
  );
  await client.query(
    `UPDATE multiplayer_publications SET revision=revision+1,json=json||'{"visibility":"private","incoming":false,"outgoing":"off"}'::jsonb WHERE workspace_id=$1`,
    [member.workspaceId],
  );
  await client.query(
    'UPDATE multiplayer_members SET active=false,version=version+1 WHERE workspace_id=$1 OR user_id=$2',
    [member.workspaceId, member.userId],
  );
  await client.query(
    "UPDATE multiplayer_invitations SET status='revoked' WHERE (workspace_id=$1 OR user_id=$2) AND status IN ('pending','accepted')",
    [member.workspaceId, member.userId],
  );
}

/** Explicit administrator assignment; email domain and shared issuer never imply company membership. */
export async function assignCompanyMembership(
  adminUrl: string,
  input: CompanyMember & { companyId: string; companyName: string },
) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(input.companyId) ||
    typeof input.companyName !== 'string' ||
    !input.companyName.trim() ||
    input.companyName.length > 100
  )
    throw new Error('Explicit company ID and name required');
  return maintenance(adminUrl, input, async (client) => {
    const current = (
      await client.query<{ company_id: string; active: boolean }>(
        'SELECT company_id,active FROM tenant_company_memberships WHERE user_id=$1',
        [input.userId],
      )
    ).rows[0];
    await client.query(
      'INSERT INTO tenant_companies(id,name) VALUES($1,$2) ON CONFLICT(id) DO NOTHING',
      [input.companyId, input.companyName.trim()],
    );
    const company = await client.query('SELECT 1 FROM tenant_companies WHERE id=$1 AND active', [
      input.companyId,
    ]);
    if (company.rowCount !== 1) throw new Error('Company is inactive');
    if (current?.active && current.company_id === input.companyId)
      return {
        userId: input.userId,
        workspaceId: input.workspaceId,
        companyId: input.companyId,
        active: true,
        changed: false,
      };
    if (current) await revokeCollaboration(client, input);
    await client.query(
      `INSERT INTO tenant_company_memberships(user_id,workspace_id,company_id) VALUES($1,$2,$3)
      ON CONFLICT(user_id) DO UPDATE SET company_id=excluded.company_id,active=true`,
      [input.userId, input.workspaceId, input.companyId],
    );
    return {
      userId: input.userId,
      workspaceId: input.workspaceId,
      companyId: input.companyId,
      active: true,
      changed: true,
    };
  });
}

/** Revoking company access does not revoke the member's personal Bot Hub. */
export async function revokeCompanyMembership(adminUrl: string, input: CompanyMember) {
  return maintenance(adminUrl, input, async (client) => {
    const result = await client.query(
      'UPDATE tenant_company_memberships SET active=false WHERE user_id=$1 AND workspace_id=$2',
      [input.userId, input.workspaceId],
    );
    if (result.rowCount !== 1) throw new Error('Company membership not found');
    await revokeCollaboration(client, input);
    return { userId: input.userId, workspaceId: input.workspaceId, active: false };
  });
}
