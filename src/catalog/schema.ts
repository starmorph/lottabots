import type { Client } from 'pg';

export const WORKSPACE_FEATURE_TABLES = [
  'workspace_catalog',
  'workspace_operations',
  'bot_action_rules',
  'bot_action_requests',
  'bot_event_triggers',
  'bot_event_deliveries',
  'bot_connection_requests',
];

export async function createWorkspaceFeatureTables(client: Client, { tenant = false } = {}) {
  const workspace = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const scope = tenant ? 'workspace_id,' : '';
  const botForeign = tenant
    ? 'FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)'
    : 'FOREIGN KEY(bot_id) REFERENCES bots(id)';
  await client.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='routine_occurrences'::regclass AND conname='routine_occurrences_kind_check' AND pg_get_constraintdef(oid) NOT LIKE '%event%') THEN
        ALTER TABLE routine_occurrences DROP CONSTRAINT routine_occurrences_kind_check;
        ALTER TABLE routine_occurrences ADD CONSTRAINT routine_occurrences_kind_check CHECK(kind IN ('scheduled','manual','event'));
      END IF;
    END $$;
    CREATE TABLE IF NOT EXISTS workspace_catalog(id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),kind TEXT NOT NULL CHECK(kind IN ('template','skill')),json JSONB NOT NULL${workspace},PRIMARY KEY(${scope}id,revision),CHECK(json->>'id'=id AND (json->>'revision')::integer=revision AND json->>'kind'=kind));
    CREATE TABLE IF NOT EXISTS workspace_operations(id TEXT NOT NULL,bot_id TEXT,json JSONB NOT NULL${workspace},${botForeign},PRIMARY KEY(${scope}id));
    CREATE TABLE IF NOT EXISTS bot_action_rules(bot_id TEXT NOT NULL,json JSONB NOT NULL${workspace},${botForeign},PRIMARY KEY(${scope}bot_id));
    CREATE TABLE IF NOT EXISTS bot_action_requests(id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,json JSONB NOT NULL${workspace},${botForeign},CHECK(json->>'id'=id AND json->>'botId'=bot_id));
    CREATE INDEX IF NOT EXISTS bot_action_requests_bot ON bot_action_requests(bot_id);
    CREATE TABLE IF NOT EXISTS bot_event_triggers(id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,json JSONB NOT NULL${workspace},${botForeign},CHECK(json->>'id'=id AND json->>'botId'=bot_id));
    CREATE TABLE IF NOT EXISTS bot_event_deliveries(id TEXT NOT NULL,bot_id TEXT NOT NULL,json JSONB NOT NULL${workspace},${botForeign},PRIMARY KEY(${scope}id));
    CREATE TABLE IF NOT EXISTS bot_connection_requests(id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,json JSONB NOT NULL${workspace},${botForeign},CHECK(json->>'id'=id AND json->>'botId'=bot_id));
  `);
}
