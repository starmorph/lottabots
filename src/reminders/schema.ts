import type { Client } from 'pg';

export const REMINDER_TABLES = ['reminders', 'reminder_requests'];

export async function createReminderTables(client: Client, { tenant = false } = {}) {
  const ownership = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const botForeign = tenant
    ? 'FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)'
    : 'FOREIGN KEY(bot_id) REFERENCES bots(id)';
  await client.query(`
  CREATE TABLE IF NOT EXISTS reminders (
   id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,json JSONB NOT NULL,
   due_at TIMESTAMPTZ NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','delivered','cancelled'))
   ${ownership},${botForeign},
   CHECK((json->>'id') IS NOT DISTINCT FROM id AND (json->>'botId') IS NOT DISTINCT FROM bot_id AND (json->>'status') IS NOT DISTINCT FROM status)
  );
  CREATE INDEX IF NOT EXISTS reminders_due ON reminders(due_at,id) WHERE status='pending';
  CREATE INDEX IF NOT EXISTS reminders_bot ON reminders(bot_id,due_at);
  CREATE TABLE IF NOT EXISTS reminder_requests (id TEXT NOT NULL,bot_id TEXT NOT NULL,json JSONB NOT NULL${ownership},${botForeign},PRIMARY KEY(${tenant ? 'workspace_id,' : ''}id));
 `);
}
