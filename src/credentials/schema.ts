import type { Client } from 'pg';
export const CREDENTIAL_TABLES = ['bot_sandbox_bindings', 'bot_credential_operations'];
export async function createCredentialTables(client: Client, { tenant = false } = {}) {
  const workspace = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const foreign = tenant
    ? 'FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)'
    : 'FOREIGN KEY(bot_id) REFERENCES bots(id)';
  await client.query(`
    CREATE TABLE IF NOT EXISTS bot_sandbox_bindings(bot_id TEXT NOT NULL,json JSONB NOT NULL${workspace},${foreign},PRIMARY KEY(${tenant ? 'workspace_id,' : ''}bot_id),group_id TEXT GENERATED ALWAYS AS (json->>'groupId') STORED UNIQUE, CHECK((json->>'botId') IS NOT DISTINCT FROM bot_id));
    CREATE TABLE IF NOT EXISTS bot_credential_operations(id TEXT NOT NULL,bot_id TEXT NOT NULL,json JSONB NOT NULL${workspace},${foreign},PRIMARY KEY(${tenant ? 'workspace_id,' : ''}id));
  `);
}
