import type { Client } from 'pg';

export const PROJECT_DRIVE_TABLES = ['project_drives', 'project_drive_bots'];

export async function createProjectDriveTables(client: Client, { tenant = false } = {}) {
  const workspace = tenant
    ? "workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id),"
    : '';
  const scope = tenant ? 'workspace_id,' : '';
  await client.query(`
    CREATE TABLE IF NOT EXISTS project_drives (
      ${workspace} id UUID NOT NULL, label TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
      PRIMARY KEY(${scope}id), UNIQUE(${scope}label));
    CREATE TABLE IF NOT EXISTS project_drive_bots (
      ${workspace} bot_id TEXT NOT NULL, drive_id UUID NOT NULL, PRIMARY KEY(${scope}bot_id),
      FOREIGN KEY(${scope}bot_id) REFERENCES bots(${scope}id),
      FOREIGN KEY(${scope}drive_id) REFERENCES project_drives(${scope}id));`);
}
