import type { Client } from 'pg';

export const FILE_TABLES = ['bot_files'];
export async function createFileTables(client: Client, { tenant = false } = {}) {
  const workspace = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const foreign = tenant
    ? 'FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)'
    : 'FOREIGN KEY(bot_id) REFERENCES bots(id)';
  await client.query(
    `CREATE TABLE IF NOT EXISTS bot_files(bot_id TEXT NOT NULL,path TEXT NOT NULL,json JSONB NOT NULL,content BYTEA NOT NULL${workspace},PRIMARY KEY(bot_id,path),${foreign});`,
  );
}
