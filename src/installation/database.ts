import { membershipChannel } from '../tenancy/activity.ts';
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { adminConnection, inSchema, identifier, migrateTenancy } from '../tenancy/schema.ts';
import { maintenance, provision, createTenantRuntimeRole } from '../tenancy/admin.ts';
import { provisionResultWriter } from '../results/schema.ts';
import { provisionRecoveryPayloadWriter } from '../results/journal-schema.ts';
import { tenantContext } from '../tenancy/capability.ts';
import { record } from '../../shared/contracts/validation.ts';
import { equal } from '../session.ts';
import { parseDirectory } from '../../shared/contracts/model-directory.ts';
import { deploymentSettings } from './deployment.ts';

export type Installation = {
  url: string;
  schema: string;
  runtime: string;
  writer: string;
  runtimePassword: string;
  writerPassword: string;
  code: string;
};
function label(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\p{Cc}]/u.test(value))
    throw Error('Invalid name');
  return value.trim();
}
function hash(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw Error('Invalid digest');
  return value;
}
async function member(client: Client, displayName: string, subject: string) {
  const scope = await provision(client, {
    issuer: 'https://team-key.invalid',
    subject,
    displayName,
  });
  await client.query(
    "INSERT INTO tenant_company_memberships(user_id,workspace_id,company_id) VALUES ($1,$2,'team')",
    [scope.userId, scope.workspaceId],
  );
  return scope;
}
async function fresh(client: Client, settings: Installation) {
  const { schema, runtime, writer } = settings;
  return !(
    await client.query(
      'SELECT 1 FROM pg_namespace WHERE nspname=$1 UNION ALL SELECT 1 FROM pg_roles WHERE rolname IN ($2,$3)',
      [schema, runtime, writer],
    )
  ).rowCount;
}
// DDL is permitted only for an explicitly confirmed, completely new installation.
// A partial initialization stays closed for administrator inspection.
async function install(settings: Installation, input: Record<string, unknown>) {
  if (!equal(input.code, settings.code) || settings.code.length < 32)
    throw Error('Invalid setup code');
  const deployment =
    input.action === 'install-guided' ? deploymentSettings(input.deployment) : null;
  const company = label(input.company),
    name = label(input.name),
    subject = hash(input.subject);
  const { url, schema, runtime, writer } = settings;
  const client = await adminConnection(url, schema);
  try {
    const lock = await client.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended(current_database()||'.team-install',0)) AS ok",
    );
    if (!lock.rows[0].ok || !(await fresh(client, settings)))
      throw Error('Installation unavailable');
    await createTenantRuntimeRole(url, {
      runtimeRole: runtime,
      password: settings.runtimePassword,
    });
    await createTenantRuntimeRole(url, { runtimeRole: writer, password: settings.writerPassword });
    await migrateTenancy(url, { schema, runtimeRole: runtime });
    await client.query('BEGIN');
    await inSchema(client, schema);
    await provisionResultWriter(client, { schema, role: writer });
    await provisionRecoveryPayloadWriter(client, { schema, role: writer });
    await client.query(`CREATE TABLE team_owner (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), user_id text NOT NULL REFERENCES tenant_users(id),
 tasks_enabled boolean NOT NULL DEFAULT false, deployment jsonb
 );
 CREATE TABLE team_links (
 id uuid PRIMARY KEY, digest text UNIQUE NOT NULL, label text NOT NULL, owner_version bigint NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '7 days')
 );
 REVOKE ALL ON team_links,team_owner FROM PUBLIC;
 CREATE FUNCTION clear_owner_links() RETURNS trigger LANGUAGE plpgsql
 SET search_path = pg_catalog, pg_temp AS $$
 BEGIN
  IF EXISTS(SELECT 1 FROM ${identifier(schema)}.team_owner WHERE user_id=OLD.user_id) THEN
   DELETE FROM ${identifier(schema)}.team_links;
  END IF;
  RETURN NULL;
 END $$;
 REVOKE ALL ON FUNCTION clear_owner_links() FROM PUBLIC;
 CREATE TRIGGER clear_owner_links AFTER UPDATE OF active,company_id OR DELETE ON tenant_company_memberships
 FOR EACH ROW EXECUTE FUNCTION clear_owner_links();`);
    await client.query("INSERT INTO tenant_companies(id,name) VALUES ('team',$1)", [company]);
    const owner = await member(client, name, subject);
    await client.query('INSERT INTO team_owner(user_id, deployment) VALUES($1, $2)', [
      owner.userId,
      deployment,
    ]);
    await client.query('COMMIT');
    return { ok: true };
  } finally {
    await client.end();
  }
}

export async function administer(settings: Installation, raw: unknown) {
  const input = record(raw);
  if (input.action === 'install' || input.action === 'install-guided')
    return install(settings, input);
  const { url, schema } = settings;
  if (input.action === 'read-tasks') {
    return maintenance(url, schema, async (client) => {
      // Older private installations have no task setting until the owner opts in.
      const current = await client.query<{ enabled: boolean | null }>(
        "SELECT (to_jsonb(o)->>'tasks_enabled')::boolean AS enabled FROM team_owner o WHERE singleton FOR SHARE",
      );
      if (current.rowCount !== 1) throw Error('Incomplete installation');
      return { enabled: current.rows[0].enabled === true };
    });
  }
  if (input.action === 'status') {
    const client = await adminConnection(url, schema);
    try {
      if (await fresh(client, settings)) return { installed: false };
      return await maintenance(url, schema, async (c) => {
        const owner = await c.query<{ deployment: unknown }>(
          "SELECT to_jsonb(o)->'deployment' AS deployment FROM team_owner o",
        );
        if (owner.rowCount !== 1) throw Error('Incomplete installation');
        const deployment = owner.rows[0].deployment;
        return deployment == null
          ? { installed: true }
          : { installed: true, deployment: deploymentSettings(deployment) };
      });
    } finally {
      await client.end();
    }
  }
  return maintenance(url, schema, async (client) => {
    // Serialize changes with owner offboarding, including company-only revocation.
    const owner = (
      await client.query<{
        user_id: string;
        workspace_id: string;
        version: number;
        team: string;
        has_setting: boolean;
      }>(`
 SELECT o.user_id,m.workspace_id,c.name AS team,to_jsonb(o) ? 'tasks_enabled' AS has_setting,m.authorization_version::integer AS version FROM team_owner o
 JOIN tenant_users u ON u.id=o.user_id
 JOIN tenant_memberships m ON m.user_id=u.id
 JOIN tenant_workspaces w ON w.id=m.workspace_id AND w.owner_user_id=u.id
 JOIN tenant_company_memberships cm ON cm.user_id=u.id AND cm.workspace_id=w.id
 JOIN tenant_companies c ON c.id=cm.company_id
 WHERE c.id='team' AND c.active AND cm.active AND u.active AND w.active AND m.active
 FOR UPDATE OF o FOR SHARE OF u,m,w,cm,c`)
    ).rows[0];
    if (input.action === 'accept') {
      if (!owner) throw Error('No active owner');
      const consumed = await client.query(
        'DELETE FROM team_links WHERE digest=$1 AND owner_version=$2 AND expires_at>clock_timestamp()',
        [hash(input.digest), owner.version],
      );
      if (consumed.rowCount !== 1) throw Error('Invalid invitation');
      await member(client, label(input.name), hash(input.subject));
      await client.query("SELECT pg_notify($1,'')", [membershipChannel(schema)]);
      return { ok: true };
    }
    const scope = tenantContext(input.scope);
    if (
      !owner ||
      owner.user_id !== scope.userId ||
      owner.workspace_id !== scope.workspaceId ||
      owner.version !== scope.authorizationVersion
    )
      return { owner: false };
    if (input.action === 'authorize-tasks') return { owner: true };
    if (input.action === 'save-directory') {
      const current = deploymentSettings(input.current);
      const directory = parseDirectory(input.directory);
      const result = await client.query(
        `UPDATE team_owner SET deployment=jsonb_set(deployment,'{directories}',
          COALESCE(deployment->'directories','{}'::jsonb) || $1::jsonb)
         WHERE singleton AND deployment->>'provider'=$2 AND deployment->>'workspaceId'=$3`,
        [{ [directory.provider]: directory }, current.provider, current.workspaceId],
      );
      if (result.rowCount !== 1) throw Error('Installation changed');
      return { owner: true, provider: directory.provider };
    }
    if (input.action === 'set-provider') {
      const current = deploymentSettings(input.current);
      const next = deploymentSettings({ ...current, provider: input.provider });
      const updated = await client.query(
        `UPDATE team_owner SET deployment=jsonb_set(
        CASE WHEN deployment ? 'directory' THEN
          jsonb_set(deployment - 'model' - 'directory','{directories}',
            jsonb_build_object($2::text,deployment->'directory') || COALESCE(deployment->'directories','{}'::jsonb))
        ELSE deployment END, '{provider}', to_jsonb($1::text))
         WHERE singleton AND NOT tasks_enabled
         AND deployment->>'provider'=$2 AND deployment->>'workspaceId'=$3`,
        [next.provider, current.provider, current.workspaceId],
      );
      if (updated.rowCount !== 1) throw Error('Installation changed');
      return { owner: true, provider: next.provider };
    }
    if (input.action === 'change-default') {
      const current = deploymentSettings(input.current);
      const next = deploymentSettings(input.deployment);
      if (!next.directory || next.workspaceId !== current.workspaceId || next.directories)
        throw Error('Missing model choice');
      const result = await client.query(
        `UPDATE team_owner SET deployment=deployment || $1::jsonb
         WHERE singleton AND tasks_enabled AND deployment->>'provider'=$2
         AND deployment->>'workspaceId'=$3 AND deployment->>'model'=$4
         AND COALESCE(deployment->'directories'->($5::text),CASE WHEN $5=$2 THEN deployment->'directory' END)=$6::jsonb`,
        [
          next,
          current.provider,
          current.workspaceId,
          input.previousModel,
          next.provider,
          next.directory,
        ],
      );
      if (result.rowCount !== 1) throw Error('Installation changed');
      return { owner: true, provider: next.provider, model: next.model };
    }
    if (input.action === 'enable-model') {
      const deployment = deploymentSettings(input.deployment);
      if (!deployment.directory) throw Error('Missing model choice');
      const saved = await client.query(
        `UPDATE team_owner SET deployment=jsonb_set(deployment || $1::jsonb,'{directories}',
        COALESCE(deployment->'directories','{}'::jsonb) || jsonb_build_object($2::text,$1::jsonb->'directory')),tasks_enabled=true WHERE singleton AND NOT tasks_enabled
        AND deployment->>'provider'=$2 AND deployment->>'workspaceId'=$3`,
        [deployment, deployment.provider, deployment.workspaceId],
      );
      if (saved.rowCount !== 1) throw Error('Installation changed');
      return { owner: true, enabled: true };
    }
    if (input.action === 'set-tasks') {
      if (typeof input.enabled !== 'boolean') throw Error('Invalid task setting');
      // Only an explicit owner action may upgrade the private installer's table.
      if (!owner.has_setting)
        await client.query(
          'ALTER TABLE team_owner ADD COLUMN IF NOT EXISTS tasks_enabled boolean NOT NULL DEFAULT false',
        );
      await client.query('UPDATE team_owner SET tasks_enabled=$1 WHERE singleton', [input.enabled]);
      return { owner: true, enabled: input.enabled };
    }
    if (input.action === 'rename') {
      await client.query("UPDATE tenant_companies SET name=$1 WHERE id='team'", [
        label(input.name),
      ]);
      await client.query("SELECT pg_notify($1,'')", [membershipChannel(schema)]);
      return { owner: true };
    }
    if (input.action === 'list') {
      const links = await client.query(
        'SELECT id,label,expires_at AS "expiresAt" FROM team_links WHERE expires_at>clock_timestamp() AND owner_version=$1 ORDER BY expires_at DESC',
        [owner.version],
      );
      const members = await client.query<{ name: string; owner: boolean }>(
        `
        SELECT u.display_name AS name, u.id=$1 AS owner
        FROM tenant_company_memberships cm
        JOIN tenant_users u ON u.id=cm.user_id
        JOIN tenant_workspaces w ON w.id=cm.workspace_id AND w.owner_user_id=u.id
        JOIN tenant_memberships m ON m.workspace_id=w.id AND m.user_id=u.id
        WHERE cm.company_id='team' AND cm.active AND u.active AND w.active AND m.active
        ORDER BY owner DESC, u.display_name, u.id`,
        [owner.user_id],
      );
      return { owner: true, team: owner.team, links: links.rows, members: members.rows };
    }
    if (input.action === 'create') {
      await client.query(
        'DELETE FROM team_links WHERE expires_at<=clock_timestamp() OR owner_version<>$1',
        [owner.version],
      );
      const id = randomUUID();
      const created = await client.query(
        'INSERT INTO team_links(id,digest,label,owner_version) SELECT $1,$2,$3,$4 WHERE (SELECT count(*) FROM team_links)<100',
        [id, hash(input.digest), label(input.label), owner.version],
      );
      if (!created.rowCount) throw Error('Link limit reached');
      return { owner: true, id };
    }
    if (input.action === 'revoke' && typeof input.id === 'string') {
      await client.query('DELETE FROM team_links WHERE id=$1', [input.id]);
      return { owner: true };
    }
    throw Error('Unknown action');
  });
}
