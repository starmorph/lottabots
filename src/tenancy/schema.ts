import { createProjectDriveTables, PROJECT_DRIVE_TABLES } from '../project-drives/schema.ts';
import { createSlackTables, secureSlackLookup, SLACK_TABLES } from '../slack/schema.ts';
import {
  createMultiplayerTables,
  createMultiplayerBotFence,
  secureMultiplayerReads,
  MULTIPLAYER_TABLES,
  MULTIPLAYER_CONTROL_TABLES,
} from '../multiplayer/schema.ts';
import {
  createConnectionCredentialTable,
  CONNECTION_CREDENTIAL_TABLE,
} from '../storage/connection-credentials.ts';
import { createWorkspaceFeatureTables, WORKSPACE_FEATURE_TABLES } from '../catalog/schema.ts';
import { createNotificationTables, NOTIFICATION_TABLES } from '../notifications/schema.ts';
import { createVaultTables, VAULT_TABLES } from '../vault/schema.ts';
import { createModelSettingsTable } from '../storage/model-settings.ts';
import { createCredentialTables, CREDENTIAL_TABLES } from '../credentials/schema.ts';
import { createOwnershipTable } from '../hosted/ownership.ts';
import { createResultTables, RESULT_TABLES } from '../results/schema.ts';
import { createRecoveryPayloadTables, RECOVERY_PAYLOAD_TABLES } from '../results/journal-schema.ts';
import { createReminderTables, REMINDER_TABLES } from '../reminders/schema.ts';
import { createNoteTables, NOTE_TABLES } from '../notes/schema.ts';
import { createFileTables, FILE_TABLES } from '../files/schema.ts';
import {
  createPeopleConversationTables,
  PEOPLE_CONVERSATION_TABLES,
  securePeopleConversationReads,
} from '../storage/people-conversations.ts';
import { createRoutineTables, ROUTINE_TABLES } from '../routines/schema.ts';
import pg, { type Client } from 'pg';

export const DATA_TABLES = [
  ...PROJECT_DRIVE_TABLES,
  ...SLACK_TABLES,
  ...MULTIPLAYER_TABLES,
  ...PEOPLE_CONVERSATION_TABLES,
  'workspace_model_settings',
  'bots',
  'tasks',
  'chats',
  'desktops',
  'artifacts',
  'receipts',
  'bot_skills',
  'skill_operations',
  'events',
  'requests',
  'migrations',
  'plugin_installations',
  'connections',
  CONNECTION_CREDENTIAL_TABLE,
  'bot_connection_grants',
  'connector_operations',
  ...CREDENTIAL_TABLES,
  ...VAULT_TABLES,
  ...ROUTINE_TABLES,
  ...NOTE_TABLES,
  ...REMINDER_TABLES,
  ...FILE_TABLES,
  ...RESULT_TABLES,
  ...RECOVERY_PAYLOAD_TABLES,
  ...NOTIFICATION_TABLES,
  ...WORKSPACE_FEATURE_TABLES,
];
export const CONTROL_TABLES = [
  ...MULTIPLAYER_CONTROL_TABLES,
  'tenant_schema',
  'tenant_users',
  'tenant_identities',
  'tenant_workspaces',
  'tenant_memberships',
];
export function identifier(value: string) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw new Error('Invalid database identifier');
  return `"${value}"`;
}
export async function adminConnection(url: string, schema: string) {
  identifier(schema);
  if (!url) throw new Error('Maintenance requires an administrator database URL');
  const client = new pg.Client({
    connectionString: url,
    application_name: 'render-bots-maintenance',
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  return client;
}
export async function inSchema(client: Client, schema: string) {
  await client.query(`SET LOCAL search_path = ${identifier(schema)}, pg_catalog`);
}

/** Explicit maintenance only. Never called by hosted startup or a scoped Store. */
export async function migrateTenancy(
  adminUrl: string,
  { schema = 'public', runtimeRole }: { schema?: string; runtimeRole: string },
) {
  identifier(runtimeRole);
  const client = await adminConnection(adminUrl, schema);
  try {
    await client.query('BEGIN');
    if (
      !(
        await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended(current_database()||$1,0)) AS acquired',
          [`.${schema}`],
        )
      ).rows[0].acquired
    )
      throw new Error('Stop the app before migrating its schema');
    const role = (
      await client.query<{
        oid: number;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
      }>(
        'SELECT oid,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=$1',
        [runtimeRole],
      )
    ).rows[0];
    if (!role || role.rolsuper || role.rolbypassrls || role.rolcreaterole || role.rolcreatedb)
      throw new Error(
        'Runtime role must exist and have no administrative or RLS bypass privileges',
      );
    if ((await client.query('SELECT 1 FROM pg_auth_members WHERE member=$1', [role.oid])).rowCount)
      throw new Error('Runtime role must not inherit other roles');
    const owner = (await client.query<{ name: string }>('SELECT current_user AS name')).rows[0]
      .name;
    if (owner === runtimeRole) throw new Error('Migration owner and runtime role must differ');
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${identifier(schema)}`);
    await inSchema(client, schema);
    const tables = (
      await client.query<{ tablename: string }>(
        'SELECT tablename FROM pg_tables WHERE schemaname=$1',
        [schema],
      )
    ).rows.map((row) => row.tablename);
    if (tables.length) {
      if (!tables.includes('tenant_schema'))
        throw new Error(
          'Refusing automatic legacy migration; use the explicit owner migration command',
        );
      const version = (
        await client.query<{ version: number; runtime_role: string }>(
          'SELECT version,runtime_role FROM tenant_schema WHERE id=1',
        )
      ).rows[0];
      if (
        ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20].includes(
          version?.version,
        ) ||
        version.runtime_role !== runtimeRole
      )
        throw new Error('Tenant schema version or runtime role mismatch');
      if (version.version === 1) {
        await createRoutineTables(client, { tenant: true });
        for (const table of ROUTINE_TABLES) await secureTable(client, table, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=2 WHERE id=1');
      }
      if (version.version < 3) {
        await createNoteTables(client, { tenant: true });
        for (const table of NOTE_TABLES) await secureTable(client, table, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=3 WHERE id=1');
      }
      if (version.version < 4) {
        await createReminderTables(client, { tenant: true });
        for (const table of REMINDER_TABLES) await secureTable(client, table, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=4 WHERE id=1');
      }
      if (version.version < 5) {
        await createFileTables(client, { tenant: true });
        for (const table of FILE_TABLES) await secureTable(client, table, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=5 WHERE id=1');
      }
      if (version.version < 6) {
        await createOwnershipTable(client);
        await secureOwnership(client, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=6 WHERE id=1');
      }
      if (version.version < 7) {
        await createCredentialTables(client, { tenant: true });
        for (const table of CREDENTIAL_TABLES) await secureTable(client, table, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=7 WHERE id=1');
      }
      if (version.version < 8) {
        await createResultTables(client, { tenant: true });
        for (const table of RESULT_TABLES) await secureTable(client, table, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=8 WHERE id=1');
      }
      if (version.version < 9) {
        await createRecoveryPayloadTables(client, { tenant: true });
        for (const table of RECOVERY_PAYLOAD_TABLES) await secureTable(client, table, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=9 WHERE id=1');
      }
      if (version.version < 10) {
        await createVaultTables(client, { tenant: true });
        for (const table of VAULT_TABLES) await secureTable(client, table, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=10 WHERE id=1');
      }
      if (version.version < 11) {
        await createModelSettingsTable(client, { tenant: true });
        await secureTable(client, 'workspace_model_settings', runtimeRole);
        await client.query('UPDATE tenant_schema SET version=11 WHERE id=1');
      }
      if (version.version < 12) {
        await createNotificationTables(client, { tenant: true });
        for (const table of NOTIFICATION_TABLES) await secureTable(client, table, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=12 WHERE id=1');
      }
      if (version.version < 13) {
        await client.query('UPDATE tenant_schema SET version=13 WHERE id=1');
      }
      if (version.version < 14) {
        await client.query('UPDATE tenant_schema SET version=14 WHERE id=1');
      }
      if (version.version < 15) {
        await createWorkspaceFeatureTables(client, { tenant: true });
        for (const table of WORKSPACE_FEATURE_TABLES) {
          await client.query(`DROP POLICY IF EXISTS workspace_isolation ON ${identifier(table)}`);
          await secureTable(client, table, runtimeRole);
        }
        await client.query('UPDATE tenant_schema SET version=15 WHERE id=1');
      }
      if (version.version < 16) {
        await createConnectionCredentialTable(client, { tenant: true });
        await client.query(
          `DROP POLICY IF EXISTS workspace_isolation ON ${identifier(CONNECTION_CREDENTIAL_TABLE)}`,
        );
        await secureTable(client, CONNECTION_CREDENTIAL_TABLE, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=16 WHERE id=1');
      }
      if (version.version < 17) {
        await createMultiplayerTables(client);
        for (const table of MULTIPLAYER_TABLES) {
          await client.query(`DROP POLICY IF EXISTS workspace_isolation ON ${identifier(table)}`);
          await secureTable(client, table, runtimeRole);
        }
        await secureMultiplayerReads(client, runtimeRole);
        await createMultiplayerBotFence(client, schema);
        await client.query('UPDATE tenant_schema SET version=17 WHERE id=1');
      }
      if (version.version < 18) {
        await createSlackTables(client);
        for (const table of SLACK_TABLES) {
          await client.query(`DROP POLICY IF EXISTS workspace_isolation ON ${identifier(table)}`);
          await secureTable(client, table, runtimeRole);
        }
        await secureSlackLookup(client, schema, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=18 WHERE id=1');
      }
      if (version.version < 19) {
        await createPeopleConversationTables(client);
        for (const table of PEOPLE_CONVERSATION_TABLES) {
          await client.query(`DROP POLICY IF EXISTS workspace_isolation ON ${identifier(table)}`);
          await secureTable(client, table, runtimeRole);
        }
        await securePeopleConversationReads(client, runtimeRole);
        await client.query('UPDATE tenant_schema SET version=19 WHERE id=1');
      }
      if (version.version < 20) {
        await createProjectDriveTables(client, { tenant: true });
        for (const table of PROJECT_DRIVE_TABLES) {
          await client.query(`DROP POLICY IF EXISTS workspace_isolation ON ${identifier(table)}`);
          await secureTable(client, table, runtimeRole);
        }
        await client.query('UPDATE tenant_schema SET version=20 WHERE id=1');
      }
      await client.query('COMMIT');
      return;
    }
    if (
      (
        await client.query(
          'SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 LIMIT 1',
          [schema],
        )
      ).rowCount ||
      (
        await client.query(
          'SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 LIMIT 1',
          [schema],
        )
      ).rowCount
    )
      throw new Error('Tenant migration requires an empty target schema');
    await client.query(`
   CREATE TABLE tenant_schema (id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,runtime_role TEXT NOT NULL);
   CREATE TABLE tenant_users (id TEXT PRIMARY KEY,display_name TEXT NOT NULL,active BOOLEAN NOT NULL DEFAULT true);
   CREATE TABLE tenant_identities (issuer TEXT NOT NULL,subject TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES tenant_users(id),PRIMARY KEY(issuer,subject));
   CREATE TABLE tenant_workspaces (id TEXT PRIMARY KEY,owner_user_id TEXT NOT NULL UNIQUE REFERENCES tenant_users(id),active BOOLEAN NOT NULL DEFAULT true,UNIQUE(id,owner_user_id));
   CREATE TABLE tenant_memberships (user_id TEXT NOT NULL,workspace_id TEXT NOT NULL,authorization_version BIGINT NOT NULL DEFAULT 1 CHECK(authorization_version>0),active BOOLEAN NOT NULL DEFAULT true,PRIMARY KEY(user_id,workspace_id),FOREIGN KEY(workspace_id,user_id) REFERENCES tenant_workspaces(id,owner_user_id));
  `);
    const tenant =
      "workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)";
    await client.query(`
   CREATE TABLE bots (seq BIGSERIAL UNIQUE,id TEXT PRIMARY KEY,json JSONB NOT NULL,${tenant},UNIQUE(workspace_id,id),CHECK(json->>'id'=id));
   CREATE TABLE tasks (seq BIGSERIAL UNIQUE,id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,created_at BIGINT NOT NULL,json JSONB NOT NULL,${tenant},UNIQUE(workspace_id,id),FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id),CHECK(json->>'id'=id AND json->>'botId'=bot_id));
   CREATE TABLE chats (seq BIGSERIAL PRIMARY KEY,id TEXT UNIQUE NOT NULL,bot_id TEXT NOT NULL,json JSONB NOT NULL,${tenant},FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id));
   CREATE TABLE desktops (seq BIGSERIAL UNIQUE,id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,json JSONB NOT NULL,${tenant},FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id),CHECK(json->>'id'=id AND json->>'botId'=bot_id));
   CREATE TABLE artifacts (seq BIGSERIAL UNIQUE,id TEXT PRIMARY KEY,created_at BIGINT NOT NULL,json JSONB NOT NULL,content BYTEA NOT NULL,${tenant},bot_id TEXT GENERATED ALWAYS AS (json->>'botId') STORED,task_id TEXT GENERATED ALWAYS AS (json->>'taskId') STORED,FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id),FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id),CHECK(json->>'id'=id));
   CREATE TABLE receipts (task_id TEXT NOT NULL,call_id TEXT NOT NULL,json JSONB NOT NULL,${tenant},PRIMARY KEY(task_id,call_id),FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id));
   CREATE TABLE bot_skills (bot_id TEXT NOT NULL,name TEXT NOT NULL,json JSONB NOT NULL,${tenant},PRIMARY KEY(bot_id,name),FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id));
   CREATE TABLE skill_operations (task_id TEXT NOT NULL,call_id TEXT NOT NULL,json JSONB NOT NULL,${tenant},PRIMARY KEY(task_id,call_id),FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id));
   CREATE TABLE events (seq BIGSERIAL PRIMARY KEY,bot_id TEXT NOT NULL,json JSONB NOT NULL,${tenant},FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id));
   CREATE TABLE requests (id TEXT NOT NULL,task_id TEXT NOT NULL,${tenant},PRIMARY KEY(workspace_id,id),FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id));
   CREATE TABLE migrations (id TEXT NOT NULL,json JSONB NOT NULL,${tenant},PRIMARY KEY(workspace_id,id));
   CREATE TABLE plugin_installations (id TEXT NOT NULL,json JSONB NOT NULL,${tenant},PRIMARY KEY(workspace_id,id));
   CREATE TABLE connections (id TEXT PRIMARY KEY,json JSONB NOT NULL,${tenant},UNIQUE(workspace_id,id));
   CREATE TABLE bot_connection_grants (connection_id TEXT NOT NULL,bot_id TEXT NOT NULL,json JSONB NOT NULL,${tenant},PRIMARY KEY(connection_id,bot_id),FOREIGN KEY(workspace_id,connection_id) REFERENCES connections(workspace_id,id),FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id));
   CREATE TABLE connector_operations (task_id TEXT NOT NULL,call_id TEXT NOT NULL,connection_id TEXT NOT NULL,input_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','completed','unknown')),result JSONB,${tenant},PRIMARY KEY(task_id,call_id),FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id),FOREIGN KEY(workspace_id,connection_id) REFERENCES connections(workspace_id,id));
   CREATE INDEX chats_bot_seq ON chats(workspace_id,bot_id,seq);
   CREATE INDEX tasks_bot_created ON tasks(workspace_id,bot_id,created_at,seq);
   CREATE INDEX events_bot_seq ON events(workspace_id,bot_id,seq);
  `);
    await client.query(`
   ALTER TABLE tasks ADD COLUMN parent_id TEXT GENERATED ALWAYS AS (json->>'parentId') STORED,
    ADD COLUMN root_id TEXT GENERATED ALWAYS AS (json->>'rootId') STORED,
    ADD COLUMN authorization_workspace_id TEXT GENERATED ALWAYS AS (json->'authorization'->>'workspaceId') STORED,
    ADD COLUMN authorization_user_id TEXT GENERATED ALWAYS AS (json->'authorization'->>'userId') STORED,
    ADD CHECK (json->'authorization' IS NULL OR (authorization_workspace_id IS NOT NULL AND authorization_user_id IS NOT NULL AND authorization_workspace_id=workspace_id)),
    ADD FOREIGN KEY(workspace_id,authorization_user_id) REFERENCES tenant_workspaces(id,owner_user_id),
    ADD FOREIGN KEY(workspace_id,parent_id) REFERENCES tasks(workspace_id,id) DEFERRABLE INITIALLY DEFERRED,
    ADD FOREIGN KEY(workspace_id,root_id) REFERENCES tasks(workspace_id,id) DEFERRABLE INITIALLY DEFERRED;
   ALTER TABLE chats ADD COLUMN task_id TEXT GENERATED ALWAYS AS (json->>'taskId') STORED,
    ADD COLUMN child_task_id TEXT GENERATED ALWAYS AS (json->>'childTaskId') STORED,
    ADD COLUMN from_bot_id TEXT GENERATED ALWAYS AS (json->>'fromBotId') STORED,
    ADD COLUMN to_bot_id TEXT GENERATED ALWAYS AS (json->>'toBotId') STORED,
    ADD FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id),
    ADD FOREIGN KEY(workspace_id,child_task_id) REFERENCES tasks(workspace_id,id),
    ADD FOREIGN KEY(workspace_id,from_bot_id) REFERENCES bots(workspace_id,id),
    ADD FOREIGN KEY(workspace_id,to_bot_id) REFERENCES bots(workspace_id,id);
  `);
    for (const table of ['bots', 'tasks', 'desktops', 'artifacts'])
      await client.query(
        `ALTER TABLE ${identifier(table)} ADD CHECK ((json->>'id') IS NOT DISTINCT FROM id)`,
      );
    await createRoutineTables(client, { tenant: true });
    await createNoteTables(client, { tenant: true });
    await createReminderTables(client, { tenant: true });
    await createFileTables(client, { tenant: true });
    await createCredentialTables(client, { tenant: true });
    await createResultTables(client, { tenant: true });
    await createRecoveryPayloadTables(client, { tenant: true });
    await createVaultTables(client, { tenant: true });
    await createModelSettingsTable(client, { tenant: true });
    await createNotificationTables(client, { tenant: true });
    await createWorkspaceFeatureTables(client, { tenant: true });
    await createConnectionCredentialTable(client, { tenant: true });
    await createMultiplayerTables(client);
    await createSlackTables(client);
    await createPeopleConversationTables(client);
    await createProjectDriveTables(client, { tenant: true });
    for (const table of DATA_TABLES) await secureTable(client, table, runtimeRole);
    // Runtime cannot create functions/views, change policy, truncate, or mutate
    // identity/membership records. RLS is a second boundary, not SQL injection protection.
    await client.query(
      `REVOKE ALL ON SCHEMA ${identifier(schema)} FROM PUBLIC; REVOKE CREATE ON SCHEMA ${identifier(schema)} FROM ${identifier(runtimeRole)}; GRANT USAGE ON SCHEMA ${identifier(schema)} TO ${identifier(runtimeRole)}; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA ${identifier(schema)} TO ${identifier(runtimeRole)};`,
    );
    for (const table of CONTROL_TABLES)
      await client.query(
        `REVOKE ALL ON ${identifier(table)} FROM PUBLIC; GRANT SELECT ON ${identifier(table)} TO ${identifier(runtimeRole)}`,
      );
    await createOwnershipTable(client);
    await secureOwnership(client, runtimeRole);
    await secureMultiplayerReads(client, runtimeRole);
    await createMultiplayerBotFence(client, schema);
    await secureSlackLookup(client, schema, runtimeRole);
    await securePeopleConversationReads(client, runtimeRole);
    await client.query('INSERT INTO tenant_schema VALUES (1,20,$1)', [runtimeRole]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function secureTable(client: Client, table: string, runtimeRole: string) {
  const quoted = identifier(table);
  await client.query(`ALTER TABLE ${quoted} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${quoted} FORCE ROW LEVEL SECURITY;
 CREATE POLICY workspace_isolation ON ${quoted} USING(workspace_id=nullif(current_setting('app.workspace_id',true),'')) WITH CHECK(workspace_id=nullif(current_setting('app.workspace_id',true),''));
 REVOKE ALL ON ${quoted} FROM PUBLIC; GRANT SELECT,INSERT,UPDATE,DELETE ON ${quoted} TO ${identifier(runtimeRole)};`);
}

async function secureOwnership(client: Client, runtimeRole: string) {
  await client.query(
    `REVOKE ALL ON runtime_ownership FROM PUBLIC; GRANT SELECT,UPDATE ON runtime_ownership TO ${identifier(runtimeRole)}`,
  );
}
