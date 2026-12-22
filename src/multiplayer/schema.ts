import type { Client } from 'pg';
import { identifier } from '../tenancy/schema.ts';

export const MULTIPLAYER_TABLES = [
  'multiplayer_outgoing',
  'multiplayer_publications',
  'multiplayer_members',
  'multiplayer_invitations',
  'multiplayer_threads',
  'multiplayer_messages',
  'multiplayer_receipts',
] as const;
export const MULTIPLAYER_CONTROL_TABLES = [
  'tenant_companies',
  'tenant_company_memberships',
] as const;

/** Installed only by the explicit tenant administrator migration. */
export async function createMultiplayerTables(client: Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS tenant_companies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT true
    );
    CREATE TABLE IF NOT EXISTS tenant_company_memberships (
      user_id TEXT PRIMARY KEY REFERENCES tenant_users(id),
      workspace_id TEXT NOT NULL UNIQUE REFERENCES tenant_workspaces(id),
      company_id TEXT NOT NULL REFERENCES tenant_companies(id),
      active BOOLEAN NOT NULL DEFAULT true,
      FOREIGN KEY(workspace_id,user_id) REFERENCES tenant_workspaces(id,owner_user_id)
    );
    CREATE INDEX IF NOT EXISTS tenant_company_memberships_company ON tenant_company_memberships(company_id);
    CREATE TABLE IF NOT EXISTS multiplayer_outgoing (
      bot_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      company_id TEXT NOT NULL REFERENCES tenant_companies(id), revision INTEGER NOT NULL CHECK(revision>0),
      outgoing TEXT NOT NULL CHECK(outgoing IN ('off','own','selected','company')),
      allowed_bot_ids TEXT[] NOT NULL DEFAULT '{}',
      FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS multiplayer_publications (
      bot_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      company_id TEXT NOT NULL REFERENCES tenant_companies(id), revision INTEGER NOT NULL CHECK(revision>0),
      json JSONB NOT NULL, UNIQUE(workspace_id,bot_id), visibility TEXT GENERATED ALWAYS AS (json->>'visibility') STORED,
      FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id) ON DELETE CASCADE,
      CHECK(visibility IS NOT NULL AND visibility IN ('private','invited','company'))
    );
    CREATE TABLE IF NOT EXISTS multiplayer_members (
      bot_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      FOREIGN KEY(workspace_id,bot_id) REFERENCES multiplayer_publications(workspace_id,bot_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES tenant_users(id),
      user_workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      access TEXT NOT NULL CHECK(access IN ('chat','request')),
      active BOOLEAN NOT NULL DEFAULT true, version INTEGER NOT NULL DEFAULT 1,
      joined_at BIGINT NOT NULL, PRIMARY KEY(bot_id,user_id),
      FOREIGN KEY(user_workspace_id,user_id) REFERENCES tenant_workspaces(id,owner_user_id)
    );
    CREATE TABLE IF NOT EXISTS multiplayer_invitations (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      bot_id TEXT NOT NULL,
      FOREIGN KEY(workspace_id,bot_id) REFERENCES multiplayer_publications(workspace_id,bot_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES tenant_users(id), user_workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined','revoked','expired')),
      created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, request_id TEXT NOT NULL,
      json JSONB NOT NULL, UNIQUE(workspace_id,request_id),
      FOREIGN KEY(user_workspace_id,user_id) REFERENCES tenant_workspaces(id,owner_user_id)
    );
    CREATE TABLE IF NOT EXISTS multiplayer_threads (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      bot_id TEXT NOT NULL,
      FOREIGN KEY(workspace_id,bot_id) REFERENCES multiplayer_publications(workspace_id,bot_id) ON DELETE CASCADE,
      requester_user_id TEXT NOT NULL REFERENCES tenant_users(id),
      requester_workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      participant_workspace_ids TEXT[] NOT NULL DEFAULT '{}',
      execution_bot_id TEXT UNIQUE, status TEXT NOT NULL,
      created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, expires_at BIGINT NOT NULL,
      request_id TEXT NOT NULL, json JSONB NOT NULL, UNIQUE(workspace_id,id),
      UNIQUE(bot_id,requester_user_id,request_id),
      FOREIGN KEY(workspace_id,execution_bot_id) REFERENCES bots(workspace_id,id),
      FOREIGN KEY(requester_workspace_id,requester_user_id) REFERENCES tenant_workspaces(id,owner_user_id),
      CHECK(status IN ('draft','pending','open','declined','closed','revoked','expired'))
    );
    CREATE INDEX IF NOT EXISTS multiplayer_threads_owner ON multiplayer_threads(workspace_id,updated_at);
    CREATE INDEX IF NOT EXISTS multiplayer_threads_requester ON multiplayer_threads(requester_workspace_id,updated_at);
    CREATE TABLE IF NOT EXISTS multiplayer_messages (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      thread_id TEXT NOT NULL,
      FOREIGN KEY(workspace_id,thread_id) REFERENCES multiplayer_threads(workspace_id,id) ON DELETE CASCADE,
      author_user_id TEXT NOT NULL REFERENCES tenant_users(id), request_id TEXT NOT NULL,
      task_id TEXT, created_at BIGINT NOT NULL, json JSONB NOT NULL,
      UNIQUE(thread_id,author_user_id,request_id),
      FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id)
    );
    CREATE TABLE IF NOT EXISTS multiplayer_receipts (
      id TEXT NOT NULL, workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      json JSONB NOT NULL, PRIMARY KEY(workspace_id,id)
    );
  `);
}

/** Owner writes keep the normal workspace policy. Read exceptions are narrow and nonrecursive. */
export async function secureMultiplayerReads(client: Client, runtimeRole: string): Promise<void> {
  const viewer = "nullif(current_setting('app.workspace_id',true),'')";
  const company = (publication: string) => `EXISTS (
    SELECT 1 FROM tenant_company_memberships cm JOIN tenant_companies c ON c.id=cm.company_id
    JOIN tenant_users u ON u.id=cm.user_id JOIN tenant_workspaces w ON w.id=cm.workspace_id
    JOIN tenant_memberships m ON m.workspace_id=w.id AND m.user_id=u.id
    WHERE cm.workspace_id=${viewer} AND cm.company_id=${publication}.company_id
      AND cm.active AND c.active AND u.active AND w.active AND m.active
      AND EXISTS(SELECT 1 FROM tenant_company_memberships oc
        JOIN tenant_users ou ON ou.id=oc.user_id
        JOIN tenant_workspaces ow ON ow.id=oc.workspace_id
        JOIN tenant_memberships om ON om.workspace_id=ow.id AND om.user_id=ou.id
        WHERE oc.workspace_id=${publication}.workspace_id AND oc.company_id=cm.company_id
          AND oc.active AND ou.active AND ow.active AND om.active))`;
  const reads: Record<string, string> = {
    multiplayer_outgoing: company('multiplayer_outgoing'),
    multiplayer_members: `user_workspace_id=${viewer}`,
    multiplayer_invitations: `user_workspace_id=${viewer}`,
    multiplayer_publications: `${company('multiplayer_publications')} AND visibility<>'private' AND (
      EXISTS (SELECT 1 FROM multiplayer_invitations mi
        WHERE mi.bot_id=multiplayer_publications.bot_id AND mi.user_workspace_id=${viewer}
          AND mi.status='pending' AND mi.expires_at>extract(epoch FROM now())*1000)
      OR (NOT EXISTS(SELECT 1 FROM multiplayer_members denied WHERE denied.bot_id=multiplayer_publications.bot_id
        AND denied.user_workspace_id=${viewer} AND NOT denied.active)
        AND (visibility='company' OR EXISTS (SELECT 1 FROM multiplayer_members mm
          WHERE mm.bot_id=multiplayer_publications.bot_id AND mm.user_workspace_id=${viewer} AND mm.active))))`,
    multiplayer_threads: `(requester_workspace_id=${viewer} OR ${viewer}=ANY(participant_workspace_ids))
      AND status NOT IN ('revoked','expired')
      AND EXISTS(SELECT 1 FROM multiplayer_publications p WHERE p.bot_id=multiplayer_threads.bot_id AND p.visibility<>'private')`,
    multiplayer_messages: `EXISTS(SELECT 1 FROM multiplayer_threads t WHERE t.id=multiplayer_messages.thread_id)`,
  };
  for (const [table, predicate] of Object.entries(reads)) {
    await client.query(`DROP POLICY IF EXISTS multiplayer_read ON ${identifier(table)};
      CREATE POLICY multiplayer_read ON ${identifier(table)} FOR SELECT TO ${identifier(runtimeRole)} USING (${predicate});`);
  }
  for (const table of MULTIPLAYER_CONTROL_TABLES) {
    await client.query(`REVOKE ALL ON ${identifier(table)} FROM PUBLIC;
      GRANT SELECT ON ${identifier(table)} TO ${identifier(runtimeRole)};`);
  }
}

/** Tombstones revoke public execution authority even when the bot row is retained. */
export async function createMultiplayerBotFence(client: Client, schema: string): Promise<void> {
  const namespace = identifier(schema);
  await client.query(`
    CREATE OR REPLACE FUNCTION ${namespace}.fence_deleted_multiplayer_bot() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
    BEGIN
      IF (NEW.json->>'deletedAt' IS NOT NULL OR NEW.json->>'deletingAt' IS NOT NULL)
        AND OLD.json->>'deletedAt' IS NULL AND OLD.json->>'deletingAt' IS NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('multiplayer-bot:'||NEW.id,0));
        UPDATE ${namespace}.multiplayer_outgoing SET outgoing='off',revision=revision+1
          WHERE bot_id=NEW.id AND workspace_id=NEW.workspace_id;
        UPDATE ${namespace}.multiplayer_publications SET revision=revision+1,
          json=json||'{"visibility":"private","incoming":false,"outgoing":"off"}'::jsonb
          WHERE bot_id=NEW.id AND workspace_id=NEW.workspace_id;
      END IF;
      RETURN NEW;
    END $fn$;
    REVOKE ALL ON FUNCTION ${namespace}.fence_deleted_multiplayer_bot() FROM PUBLIC;
    DROP TRIGGER IF EXISTS fence_deleted_multiplayer_bot ON ${namespace}.bots;
    CREATE TRIGGER fence_deleted_multiplayer_bot AFTER UPDATE OF json ON ${namespace}.bots
      FOR EACH ROW EXECUTE FUNCTION ${namespace}.fence_deleted_multiplayer_bot();
  `);
}
