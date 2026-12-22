import type { Client } from 'pg';

export const NOTE_TABLES = ['bot_notes', 'note_requests'];
export async function createNoteTables(client: Client, { tenant = false } = {}) {
  const workspace = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const botForeign = tenant
    ? 'FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)'
    : 'FOREIGN KEY(bot_id) REFERENCES bots(id)';
  const taskForeign = tenant
    ? 'FOREIGN KEY(workspace_id,source_task_id) REFERENCES tasks(workspace_id,id)'
    : 'FOREIGN KEY(source_task_id) REFERENCES tasks(id)';
  await client.query(`
 CREATE TABLE IF NOT EXISTS bot_notes(id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,json JSONB NOT NULL${workspace},${botForeign},source_task_id TEXT GENERATED ALWAYS AS (json->>'sourceTaskId') STORED,${taskForeign},CHECK((json->>'id') IS NOT DISTINCT FROM id AND (json->>'botId') IS NOT DISTINCT FROM bot_id));
 CREATE INDEX IF NOT EXISTS bot_notes_bot ON bot_notes(bot_id);
 CREATE TABLE IF NOT EXISTS note_requests(id TEXT NOT NULL,bot_id TEXT NOT NULL,json JSONB NOT NULL${workspace},${botForeign},PRIMARY KEY(${tenant ? 'workspace_id,' : ''}id));
 `);
}
