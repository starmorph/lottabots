import type { Client } from 'pg';

export const SLACK_TABLES = [
  'slack_accounts',
  'slack_link_codes',
  'slack_conversations',
  'slack_inbox',
  'slack_outbox',
];
export async function createSlackTables(client: Client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS slack_accounts (
      workspace_id TEXT PRIMARY KEY REFERENCES tenant_workspaces(id), user_id TEXT NOT NULL,
      authorization_version INTEGER NOT NULL, team_id TEXT NOT NULL, slack_user_id TEXT NOT NULL,
      link_id TEXT NOT NULL, linked_at BIGINT NOT NULL, preferences JSONB NOT NULL,
      UNIQUE(team_id,slack_user_id), FOREIGN KEY(workspace_id,user_id) REFERENCES tenant_workspaces(id,owner_user_id)
    );
    CREATE TABLE IF NOT EXISTS slack_link_codes (
      workspace_id TEXT PRIMARY KEY REFERENCES tenant_workspaces(id), user_id TEXT NOT NULL,
      authorization_version INTEGER NOT NULL, digest TEXT NOT NULL, expires_at BIGINT NOT NULL,
      FOREIGN KEY(workspace_id,user_id) REFERENCES tenant_workspaces(id,owner_user_id)
    );
    CREATE TABLE IF NOT EXISTS slack_conversations (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      thread_id TEXT NOT NULL, bot_id TEXT NOT NULL, json JSONB NOT NULL,
      FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS slack_conversation_thread ON slack_conversations(workspace_id,thread_id);
    CREATE TABLE IF NOT EXISTS slack_inbox (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      digest TEXT NOT NULL, status TEXT NOT NULL, created_at BIGINT NOT NULL, json JSONB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS slack_inbox_pending ON slack_inbox(workspace_id,status,created_at);
    CREATE TABLE IF NOT EXISTS slack_outbox (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES tenant_workspaces(id),
      status TEXT NOT NULL, created_at BIGINT NOT NULL, json JSONB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS slack_outbox_pending ON slack_outbox(workspace_id,status,created_at);
  `);
}

/** The lookup exposes only current membership routing, never another workspace's content. */
export async function secureSlackLookup(client: Client, schema: string, runtimeRole: string) {
  // Managed Postgres administrators do not bypass forced RLS. Permit the trusted
  // migration/function owner to resolve account routing, while runtime requests
  // retain workspace-only access. The runtime cannot inherit this owner role.
  const owner = (await client.query<{ name: string }>('SELECT current_user AS name')).rows[0].name;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(owner)) throw new Error('Invalid Slack lookup owner');
  await client.query(`DROP POLICY IF EXISTS slack_identity_lookup ON slack_accounts;
    CREATE POLICY slack_identity_lookup ON slack_accounts FOR SELECT TO "${owner}" USING (true)`);
  // Both identifiers have already passed the tenancy migration's identifier validation.
  await client.query(`CREATE OR REPLACE FUNCTION resolve_slack_account(team TEXT, slack_user TEXT)
    RETURNS TABLE("userId" TEXT,"workspaceId" TEXT,"authorizationVersion" INTEGER)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path="${schema}",pg_catalog AS $$
      SELECT a.user_id,a.workspace_id,a.authorization_version FROM slack_accounts a
      JOIN tenant_memberships m ON m.user_id=a.user_id AND m.workspace_id=a.workspace_id
      JOIN tenant_users u ON u.id=m.user_id JOIN tenant_workspaces w ON w.id=m.workspace_id
      WHERE a.team_id=team AND a.slack_user_id=slack_user AND m.active AND u.active AND w.active
        AND m.authorization_version=a.authorization_version
    $$;
    REVOKE ALL ON FUNCTION resolve_slack_account(TEXT,TEXT) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION resolve_slack_account(TEXT,TEXT) TO "${runtimeRole}";`);
}
