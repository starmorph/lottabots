import type { Client } from 'pg';
export const VAULT_TABLES = ['bot_secret_requests', 'bot_vault_secrets'];
export async function createVaultTables(client: Client, { tenant = false } = {}) {
  const scope = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const foreign = tenant
    ? 'FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)'
    : 'FOREIGN KEY(bot_id) REFERENCES bots(id)';
  const prefix = tenant ? 'workspace_id,' : '';
  await client.query(`
    CREATE TABLE IF NOT EXISTS bot_secret_requests (
      id TEXT NOT NULL, bot_id TEXT NOT NULL, json JSONB NOT NULL${scope},
      ${foreign}, PRIMARY KEY(${prefix}id),
      CHECK(json->>'id'=id AND json->>'botId'=bot_id)
    );
    CREATE TABLE IF NOT EXISTS bot_vault_secrets (
      id TEXT NOT NULL, bot_id TEXT NOT NULL, json JSONB NOT NULL,
      ciphertext TEXT NOT NULL${scope}, ${foreign}, PRIMARY KEY(${prefix}id),
      CHECK(json->>'id'=id AND json->>'botId'=bot_id),
      CHECK(ciphertext LIKE 'vault:v%')
    );
  `);
}
