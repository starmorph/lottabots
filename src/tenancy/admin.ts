import { NOTIFICATION_TABLES } from '../notifications/schema.ts';
import { membershipChannel } from './activity.ts';
import type { Client } from 'pg';
import { record } from '../../shared/contracts/validation.ts';
type IdentityInput = { issuer: string; subject: string; displayName?: string };
import { randomUUID, randomBytes } from 'node:crypto';
import { BOT_DEFAULTS } from '../store.ts';
import { insertOnboardingWelcome } from '../storage/starter-welcome.ts';
import { defaultAvatar } from '../../shared/contracts/avatar.ts';
import { adminConnection, inSchema, identifier, DATA_TABLES } from './schema.ts';

const identityInput = ({ issuer, subject, displayName = 'User' }: IdentityInput) => {
  let parsed;
  try {
    parsed = new URL(issuer);
  } catch {
    throw new Error('Explicit owner issuer URL required');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    typeof subject !== 'string' ||
    !subject ||
    subject.length > 512 ||
    subject.includes('\0')
  )
    throw new Error('Explicit HTTPS issuer and nonempty subject required');
  if (typeof displayName !== 'string' || !displayName.trim() || displayName.length > 100)
    throw new Error('Invalid display name');
  return { issuer, subject, displayName };
};
export async function maintenance<T>(
  url: string,
  schema: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = await adminConnection(url, schema);
  try {
    await client.query('BEGIN');
    await inSchema(client, schema);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}
export async function provision(client: Client, input: IdentityInput, { seed = true } = {}) {
  const { issuer, subject, displayName } = identityInput(input);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `identity:${issuer}:${subject}`,
  ]);
  const previous = (
    await client.query<{ user_id: string }>(
      'SELECT user_id FROM tenant_identities WHERE issuer=$1 AND subject=$2',
      [issuer, subject],
    )
  ).rows[0];
  if (previous)
    throw new Error('Identity is already provisioned; it cannot claim another workspace');
  const userId = `usr_${randomUUID()}`,
    workspaceId = `ws_${randomUUID()}`;
  await client.query('INSERT INTO tenant_users(id,display_name) VALUES ($1,$2)', [
    userId,
    displayName,
  ]);
  await client.query('INSERT INTO tenant_identities VALUES ($1,$2,$3)', [issuer, subject, userId]);
  await client.query('INSERT INTO tenant_workspaces(id,owner_user_id) VALUES ($1,$2)', [
    workspaceId,
    userId,
  ]);
  await client.query('INSERT INTO tenant_memberships(user_id,workspace_id) VALUES ($1,$2)', [
    userId,
    workspaceId,
  ]);
  await client.query("SELECT set_config('app.workspace_id',$1,true)", [workspaceId]);
  if (seed) {
    for (const template of BOT_DEFAULTS) {
      const id = `bot-${randomUUID()}`,
        bot = {
          ...template,
          id,
          paused: false,
          avatar: defaultAvatar(id),
          createdAt: Date.now(),
          ...(template.templateId === 'onboarding'
            ? { onboarding: { version: 1, startedAt: Date.now(), explored: {}, completed: {} } }
            : {}),
        };
      await client.query('INSERT INTO bots(id,json) VALUES ($1,$2)', [id, bot]);
      if (template.id === 'onboarding') await insertOnboardingWelcome(client, id);
    }
    await client.query("INSERT INTO migrations(id,json) VALUES ('initial-bots-v1',$1)", [
      { initialized: true },
    ]);
  }
  return { userId, workspaceId, authorizationVersion: 1 };
}
export async function provisionIdentity(
  adminUrl: string,
  { schema = 'public', ...identity }: IdentityInput & { schema?: string },
) {
  return maintenance(adminUrl, schema, (client) => provision(client, identity));
}
export async function revokeMembership(
  adminUrl: string,
  {
    schema = 'public',
    userId,
    workspaceId,
  }: { schema?: string; userId: string; workspaceId: string },
) {
  return maintenance(adminUrl, schema, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `membership:${userId}:${workspaceId}`,
    ]);
    const result = await client.query<{ authorizationVersion: number }>(
      'UPDATE tenant_memberships SET active=false,authorization_version=authorization_version+1 WHERE user_id=$1 AND workspace_id=$2 RETURNING authorization_version::integer AS "authorizationVersion"',
      [userId, workspaceId],
    );
    if (result.rowCount !== 1) throw new Error('Membership not found');
    await client.query("SELECT set_config('app.workspace_id',$1,true)", [workspaceId]);
    await client.query(
      'UPDATE bots SET json=json||\'{"paused":true}\'::jsonb WHERE workspace_id=$1',
      [workspaceId],
    );
    await client.query(
      "UPDATE tasks SET json=json||jsonb_build_object('status','cancelled','result','Bot Hub access was revoked.','attemptId',null,'executionId',null,'finishedAt',$2::bigint) WHERE workspace_id=$1 AND json->>'status' IN ('queued','dispatching','running')",
      [workspaceId, Date.now()],
    );
    await client.query("SELECT pg_notify($1,'')", [membershipChannel(schema)]);
    return { userId, workspaceId, ...result.rows[0] };
  });
}

/** Explicit stopped-database restore fencing. References to source sandboxes are
 * retained only as inventory: a restored app must never terminate source resources. */
export async function quarantineRestoredTenancy(
  adminUrl: string,
  {
    schema = 'public',
    expectedDatabase,
    operationId,
  }: { schema?: string; expectedDatabase: string; operationId: string },
) {
  if (
    typeof expectedDatabase !== 'string' ||
    !expectedDatabase ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(operationId || '')
  )
    throw new Error('Restore requires an explicit database name and operation UUID');
  return maintenance(adminUrl, schema, async (client) => {
    if (
      (await client.query<{ name: string }>('SELECT current_database() AS name')).rows[0].name !==
      expectedDatabase
    )
      throw new Error('Restore target database does not match');
    if (
      !(
        await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended(current_database()||$1,0)) AS acquired',
          [`.${schema}`],
        )
      ).rows[0].acquired
    )
      throw new Error('Stop the tenant app before fencing a restored database');
    if (
      (await client.query<{ version: number }>('SELECT version FROM tenant_schema WHERE id=1'))
        .rows[0]?.version !== 20
    )
      throw new Error('Migrate the restored schema before quarantine');
    const workspaces = (
      await client.query<{ id: string }>('SELECT id FROM tenant_workspaces ORDER BY id')
    ).rows;
    let changed = 0,
      sandboxReferences = 0;
    const timestamp = Date.now(),
      marker = `restore-quarantine:${operationId}`;
    for (const { id: workspaceId } of workspaces) {
      await client.query("SELECT set_config('app.workspace_id',$1,true)", [workspaceId]);
      if (
        (
          await client.query('SELECT 1 FROM migrations WHERE id=$1 AND workspace_id=$2', [
            marker,
            workspaceId,
          ])
        ).rowCount
      )
        continue;
      await client.query(
        'UPDATE tenant_memberships SET authorization_version=authorization_version+1 WHERE workspace_id=$1',
        [workspaceId],
      );
      await client.query(
        'UPDATE bots SET json=json||\'{"paused":true}\'::jsonb WHERE workspace_id=$1',
        [workspaceId],
      );
      await client.query(
        "UPDATE tasks SET json=json||jsonb_build_object('status','interrupted','result','Database restore requires a new authorized task.','attemptId',null,'executionId',null,'finishedAt',$2::bigint) WHERE workspace_id=$1 AND json->>'status' IN ('queued','dispatching','running','waiting')",
        [workspaceId, timestamp],
      );
      await client.query(
        "UPDATE tasks SET json=json||jsonb_build_object('restoreQuarantined',true,'recovery',(CASE WHEN jsonb_typeof(json->'recovery')='object' THEN json->'recovery' ELSE '{}'::jsonb END)||'{\"status\":\"quarantined\"}'::jsonb) WHERE workspace_id=$1",
        [workspaceId],
      );
      // Preserve completed bytes as quarantined inventory, but no capability
      // issued by the source installation may write into the restored database.
      await client.query(
        "UPDATE result_outbox SET token_hash=encode(sha256(convert_to($2||id::text,'UTF8')),'hex') WHERE workspace_id=$1",
        [workspaceId, randomBytes(32).toString('hex')],
      );
      await client.query(
        "UPDATE recovery_payloads SET token_hash=encode(sha256(convert_to($2||id::text,'UTF8')),'hex') WHERE workspace_id=$1",
        [workspaceId, randomBytes(32).toString('hex')],
      );
      await client.query(
        'UPDATE bot_action_requests SET json=json||\'{"status":"denied","expiresAt":0}\'::jsonb WHERE workspace_id=$1',
        [workspaceId],
      );
      await client.query(
        'UPDATE bot_connection_requests SET json=json||\'{"status":"dismissed"}\'::jsonb WHERE workspace_id=$1',
        [workspaceId],
      );
      await client.query(
        "UPDATE bot_event_triggers SET json=(json - 'nonce')||jsonb_build_object('enabled',false,'expiresAt',0,'version',(json->>'version')::integer+1) WHERE workspace_id=$1",
        [workspaceId],
      );
      await client.query(
        "UPDATE multiplayer_outgoing SET outgoing='off',revision=revision+1 WHERE workspace_id=$1",
        [workspaceId],
      );
      await client.query(
        'UPDATE multiplayer_publications SET revision=revision+1,json=json||\'{"visibility":"private","incoming":false,"outgoing":"off"}\'::jsonb WHERE workspace_id=$1',
        [workspaceId],
      );
      await client.query(
        'UPDATE multiplayer_members SET active=false,version=version+1 WHERE workspace_id=$1',
        [workspaceId],
      );
      await client.query(
        "UPDATE multiplayer_invitations SET status='revoked' WHERE workspace_id=$1",
        [workspaceId],
      );
      await client.query(
        "UPDATE multiplayer_threads SET status='revoked',updated_at=$2 WHERE workspace_id=$1",
        [workspaceId, timestamp],
      );
      await client.query('DELETE FROM multiplayer_receipts WHERE workspace_id=$1', [workspaceId]);
      await client.query('DELETE FROM project_drive_bots WHERE workspace_id=$1', [workspaceId]);
      await client.query('UPDATE project_drives SET revision=revision+1 WHERE workspace_id=$1', [
        workspaceId,
      ]);
      // A restored backup must not resurrect deleted secret values or grants.
      await client.query('DELETE FROM bot_vault_secrets WHERE workspace_id=$1', [workspaceId]);
      await client.query('DELETE FROM bot_secret_requests WHERE workspace_id=$1', [workspaceId]);
      // Push subscriptions and queued alerts are authority from the source installation.
      await client.query('DELETE FROM notification_installations WHERE workspace_id=$1', [
        workspaceId,
      ]);
      await client.query(
        'UPDATE bot_sandbox_bindings SET json=json||\'{"status":"unknown"}\'::jsonb WHERE workspace_id=$1',
        [workspaceId],
      );
      const desktops = (
        await client.query<{
          json: import('../../shared/contracts/entities.ts').DesktopRecord;
          id: string;
        }>('SELECT id,json FROM desktops WHERE workspace_id=$1', [workspaceId])
      ).rows;
      for (const desktop of desktops) {
        if (desktop.json.sandboxId) sandboxReferences++;
        const json = {
          ...desktop.json,
          restoreSourceSandboxId:
            desktop.json.sandboxId || desktop.json.restoreSourceSandboxId || null,
          restoreQuarantinedAt: timestamp,
          sandboxId: null,
          desktopRunId: null,
          token: randomBytes(32).toString('hex'),
          status: 'stopped',
          stopped: true,
          workspaceReady: false,
        };
        await client.query('UPDATE desktops SET json=$2 WHERE id=$1', [desktop.id, json]);
      }
      await client.query(
        'UPDATE routines SET json=json||\'{"enabled":false,"nextRunAt":null,"nextLocalTime":null}\'::jsonb WHERE workspace_id=$1',
        [workspaceId],
      );
      await client.query(
        "UPDATE reminders SET status='cancelled',json=json||jsonb_build_object('status','cancelled','cancelledAt',$2::bigint,'updatedAt',$2::bigint,'version',(json->>'version')::integer+1) WHERE workspace_id=$1 AND status='pending'",
        [workspaceId, timestamp],
      );
      await client.query('DELETE FROM connection_oauth_credentials WHERE workspace_id=$1', [
        workspaceId,
      ]);
      await client.query(
        "UPDATE connections SET json=json||jsonb_build_object('status','reconnect_required','version',coalesce((json->>'version')::integer,0)+1) WHERE workspace_id=$1",
        [workspaceId],
      );
      await client.query(
        "UPDATE connector_operations SET state='unknown' WHERE workspace_id=$1 AND state='pending'",
        [workspaceId],
      );
      await client.query('INSERT INTO migrations(id,json) VALUES ($1,$2)', [
        marker,
        { operationId, kind: 'restore-quarantine', timestamp },
      ]);
      changed++;
    }
    return {
      operationId,
      workspaces: workspaces.length,
      quarantined: changed,
      sourceSandboxReferences: sandboxReferences,
      sourceResourcesTouched: false,
    };
  });
}

/** No rotation or privilege escalation of existing roles. Secret stays in the
 * maintenance environment and is never included in the returned report. */
export async function createTenantRuntimeRole(
  adminUrl: string,
  { runtimeRole, password }: { runtimeRole: string; password: string | undefined },
) {
  identifier(runtimeRole);
  if (typeof password !== 'string' || password.length < 32 || password.includes('\0'))
    throw new Error(
      'Provide a runtime password of at least 32 characters through the maintenance environment',
    );
  return maintenance(adminUrl, 'public', async (client) => {
    if ((await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [runtimeRole])).rowCount)
      throw new Error('Runtime role already exists; no credentials or permissions were changed');
    const sql = (
      await client.query<{ command: string }>(
        "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT', $1::text,$2::text) AS command",
        [runtimeRole, password],
      )
    ).rows[0].command;
    await client.query(sql);
    return { runtimeRole, created: true };
  });
}

/** Copy into a separate migrated schema while holding the legacy owner lock.
 * Source remains unchanged for rollback. No copied task or capability may resume.
 * Existing sandbox IDs remain cleanup inventory; migration makes no cloud calls.
 */
export async function migrateLegacyOwner(
  adminUrl: string,
  {
    sourceSchema = 'public',
    schema,
    issuer,
    subject,
    displayName,
  }: IdentityInput & { sourceSchema?: string; schema: string },
) {
  identifier(sourceSchema);
  identifier(schema);
  if (sourceSchema === schema)
    throw new Error('Legacy migration requires a separate target schema');
  return maintenance(adminUrl, schema, async (client) => {
    const lock = (
      await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended(current_database()||$1,0)) AS acquired',
        [`.${sourceSchema}`],
      )
    ).rows[0];
    if (!lock.acquired) throw new Error('Stop the legacy app before migrating its owner');
    const targetLock = (
      await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended(current_database()||$1,0)) AS acquired',
        [`.${schema}`],
      )
    ).rows[0];
    if (!targetLock.acquired) throw new Error('Stop the tenant app before importing legacy data');
    if ((await client.query('SELECT 1 FROM tenant_workspaces LIMIT 1')).rowCount)
      throw new Error(
        'Legacy migration requires an empty target; refusing an ambiguous owner claim',
      );
    const sourceTables = (
      await client.query<{ tablename: string }>(
        'SELECT tablename FROM pg_tables WHERE schemaname=$1',
        [sourceSchema],
      )
    ).rows.map((row) => row.tablename);
    if (!sourceTables.includes('bots') || sourceTables.includes('tenant_schema'))
      throw new Error('Source is not a legacy workspace');
    const context = await provision(client, { issuer, subject, displayName }, { seed: false });
    const columns: Record<string, string[]> = {
      project_drives: ['id', 'label', 'revision'],
      workspace_catalog: ['id', 'revision', 'kind', 'json'],
      workspace_operations: ['id', 'bot_id', 'json'],
      bot_action_rules: ['bot_id', 'json'],
      bot_action_requests: ['id', 'bot_id', 'json'],
      bot_event_triggers: ['id', 'bot_id', 'json'],
      bot_event_deliveries: ['id', 'bot_id', 'json'],
      bot_connection_requests: ['id', 'bot_id', 'json'],
      bot_files: ['bot_id', 'path', 'json', 'content'],
      bot_secret_requests: ['id', 'bot_id', 'json'],
      bot_vault_secrets: ['id', 'bot_id', 'json', 'ciphertext'],
      bots: ['id', 'json'],
      tasks: ['id', 'bot_id', 'created_at', 'json'],
      chats: ['id', 'bot_id', 'json'],
      desktops: ['id', 'bot_id', 'json'],
      artifacts: ['id', 'created_at', 'json', 'content'],
      receipts: ['task_id', 'call_id', 'json'],
      bot_skills: ['bot_id', 'name', 'json'],
      skill_operations: ['task_id', 'call_id', 'json'],
      recovery_payloads: [
        'id',
        'task_id',
        'identity',
        'token_hash',
        'digest',
        'payload_bytes',
        'payload_phase',
        'payload',
        'ready_at',
        'created_at',
        'applied_at',
      ],
      result_outbox: [
        'id',
        'task_id',
        'identity',
        'token_hash',
        'payload',
        'digest',
        'created_at',
        'ready_at',
        'delivered_at',
      ],
      events: ['bot_id', 'json'],
      requests: ['id', 'task_id'],
      migrations: ['id', 'json'],
      workspace_model_settings: ['id', 'json'],
      plugin_installations: ['id', 'json'],
      connections: ['id', 'json'],
      bot_connection_grants: ['connection_id', 'bot_id', 'json'],
      connector_operations: [
        'task_id',
        'call_id',
        'connection_id',
        'input_hash',
        'state',
        'result',
      ],
      routines: ['id', 'bot_id', 'json'],
      routine_occurrences: [
        'id',
        'routine_id',
        'schedule_version',
        'kind',
        'scheduled_at',
        'local_time',
        'json',
      ],
      routine_requests: ['id', 'bot_id', 'json'],
      bot_notes: ['id', 'bot_id', 'json'],
      note_requests: ['id', 'bot_id', 'json'],
      bot_sandbox_bindings: ['bot_id', 'json'],
      bot_credential_operations: ['id', 'bot_id', 'json'],
      reminders: ['id', 'bot_id', 'json', 'due_at', 'status'],
      reminder_requests: ['id', 'bot_id', 'json'],
    };
    // Composite FKs intentionally fail/rollback corrupt or orphaned legacy data;
    // never silently discard records to force migration through.
    for (const table of DATA_TABLES) {
      // Never transfer push authority or queued alerts to a different hub owner.
      if (
        table === 'project_drive_bots' ||
        NOTIFICATION_TABLES.includes(table) ||
        !sourceTables.includes(table)
      )
        continue;
      const rows = (
        await client.query<Record<string, unknown>>(
          `SELECT ${columns[table].map(identifier).join(',')} FROM ${identifier(sourceSchema)}.${identifier(table)}${['bots', 'tasks', 'chats', 'desktops', 'artifacts', 'events'].includes(table) ? ' ORDER BY seq' : ''}`,
        )
      ).rows;
      if (table === 'bot_vault_secrets' && rows.length)
        throw new Error(
          'Remove stored vault secrets before changing hub ownership. Encryption context cannot be reassigned.',
        );
      for (const row of rows) {
        const json = record(row.json);
        if (table === 'bot_action_requests') row.json = { ...json, status: 'denied', expiresAt: 0 };
        if (table === 'bot_connection_requests') row.json = { ...json, status: 'dismissed' };
        if (table === 'bot_event_triggers') {
          const { nonce: _nonce, ...trigger } = json;
          row.json = {
            ...trigger,
            enabled: false,
            expiresAt: 0,
            version: Number(json.version) + 1,
          };
        }
        if (table === 'bot_secret_requests')
          row.json = { ...json, status: 'cancelled', expiresAt: 0 };
        if (table === 'bot_sandbox_bindings') row.json = { ...json, status: 'unknown' };
        // Keep source provenance and result bytes untouched. Imported tasks
        // are quarantined, and copied result-write capabilities are invalidated.
        if (['result_outbox', 'recovery_payloads'].includes(table))
          row.token_hash = randomBytes(32).toString('hex');
        if (table === 'reminders' && row.status === 'pending') {
          row.status = 'cancelled';
          row.json = {
            ...json,
            status: 'cancelled',
            cancelledAt: Date.now(),
            updatedAt: Date.now(),
            version: Number(json.version) + 1,
            authorization: context,
          };
        }
        if (table === 'routines')
          row.json = {
            ...json,
            enabled: false,
            nextRunAt: null,
            nextLocalTime: null,
            authorization: context,
          };
        if (table === 'bots') row.json = { ...json, paused: true };
        if (
          table === 'tasks' &&
          ['queued', 'dispatching', 'running', 'waiting'].includes(String(json.status))
        )
          row.json = {
            ...json,
            status: 'interrupted',
            attemptId: null,
            executionId: null,
            finishedAt: Date.now(),
            result: 'Owner migration interrupted this task; work was not replayed.',
          };
        if (table === 'tasks')
          row.json = {
            ...record(row.json),
            restoreQuarantined: true,
            recovery: { ...record(record(row.json).recovery), status: 'quarantined' },
          };
        if (table === 'desktops')
          row.json = {
            ...json,
            token: randomBytes(32).toString('hex'),
            stopped: true,
            status: json.sandboxId ? 'cleanup-needed' : 'stopped',
            workspaceReady: false,
          };
        if (table === 'connections')
          row.json = { ...json, status: 'reconnect_required', version: Number(json.version) + 1 };
        if (table === 'connector_operations' && row.state === 'pending') row.state = 'unknown';
        await client.query(
          `INSERT INTO ${identifier(table)}(${columns[table].map(identifier).join(',')}) VALUES (${columns[table].map((_, index: number) => `$${index + 1}`).join(',')})`,
          columns[table].map((column: string) => row[column]),
        );
      }
    }
    return context;
  });
}
