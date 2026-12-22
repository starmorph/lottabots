import type { Client } from 'pg';

export const ROUTINE_TABLES = ['routines', 'routine_occurrences', 'routine_requests'];

/** Called by the legacy owner or the explicit tenant administrator migration. */
export async function createRoutineTables(client: Client, { tenant = false } = {}) {
  const ownership = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const botForeign = tenant
    ? 'FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)'
    : 'FOREIGN KEY(bot_id) REFERENCES bots(id)';
  const routineForeign = tenant
    ? 'FOREIGN KEY(workspace_id,routine_id) REFERENCES routines(workspace_id,id)'
    : 'FOREIGN KEY(routine_id) REFERENCES routines(id)';
  await client.query(`
    CREATE TABLE IF NOT EXISTS routines (id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,json JSONB NOT NULL${ownership},${botForeign}${tenant ? ',UNIQUE(workspace_id,id)' : ''},CHECK((json->>'id') IS NOT DISTINCT FROM id AND (json->>'botId') IS NOT DISTINCT FROM bot_id));
    CREATE TABLE IF NOT EXISTS routine_occurrences (id TEXT PRIMARY KEY,routine_id TEXT NOT NULL,schedule_version INTEGER NOT NULL CHECK(schedule_version>0),kind TEXT NOT NULL CHECK(kind IN ('scheduled','manual','event')),scheduled_at TIMESTAMPTZ NOT NULL,local_time TEXT NOT NULL,json JSONB NOT NULL${ownership},${routineForeign},task_id TEXT GENERATED ALWAYS AS (json->>'taskId') STORED,${tenant ? 'FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id)' : 'FOREIGN KEY(task_id) REFERENCES tasks(id)'},CHECK((json->>'id') IS NOT DISTINCT FROM id AND (json->>'routineId') IS NOT DISTINCT FROM routine_id));
    CREATE UNIQUE INDEX IF NOT EXISTS routine_occurrence_utc ON routine_occurrences(routine_id,schedule_version,scheduled_at) WHERE kind='scheduled';
    CREATE UNIQUE INDEX IF NOT EXISTS routine_occurrence_wall ON routine_occurrences(routine_id,schedule_version,local_time) WHERE kind='scheduled';
    CREATE INDEX IF NOT EXISTS routine_history ON routine_occurrences(routine_id,scheduled_at DESC);
    CREATE TABLE IF NOT EXISTS routine_requests (id TEXT NOT NULL,bot_id TEXT NOT NULL,json JSONB NOT NULL${ownership},${botForeign},PRIMARY KEY(${tenant ? 'workspace_id,' : ''}id));
  `);
}
