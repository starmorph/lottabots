import type { Client } from 'pg';
export const NOTIFICATION_TABLES = [
  'notification_installations',
  'notification_presence',
  'notification_outbox',
];
export async function createNotificationTables(client: Client, { tenant = false } = {}) {
  const scope = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const key = tenant ? 'workspace_id,' : '';
  await client.query(`
    CREATE TABLE IF NOT EXISTS notification_installations (
      id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
      generation TEXT NOT NULL, expires_at BIGINT NOT NULL, json JSONB NOT NULL ${scope},
      PRIMARY KEY(${key}id)
    );
    CREATE INDEX IF NOT EXISTS notification_installations_session ON notification_installations(session_id);
    CREATE TABLE IF NOT EXISTS notification_presence (
      installation_id TEXT NOT NULL, source_id TEXT NOT NULL, bot_id TEXT NOT NULL,
      expires_at BIGINT NOT NULL ${scope}, PRIMARY KEY(${key}installation_id,source_id),
      FOREIGN KEY(${key}installation_id) REFERENCES notification_installations(${key}id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS notification_presence_expiry ON notification_presence(expires_at);
    CREATE TABLE IF NOT EXISTS notification_outbox (
      id TEXT NOT NULL, installation_id TEXT NOT NULL, generation TEXT NOT NULL,
      bot_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL ${scope},
      PRIMARY KEY(${key}id,installation_id),
      FOREIGN KEY(${key}installation_id) REFERENCES notification_installations(${key}id) ON DELETE CASCADE,
      FOREIGN KEY(${key}bot_id) REFERENCES bots(${key}id) ON DELETE CASCADE,
      CHECK(status IN ('pending','sending','sent','unknown','rejected','suppressed'))
    );
    CREATE INDEX IF NOT EXISTS notification_outbox_pending ON notification_outbox(created_at) WHERE status='pending';
  `);
}
