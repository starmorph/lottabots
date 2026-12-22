import type { Client } from 'pg';
import { provisionFileResultWriter } from './file-writer-schema.ts';
import { RESULT_BYTES_LIMIT } from '../../shared/contracts/result-outbox.ts';

export const RESULT_TABLES = ['result_outbox'];
export function resultIdentifier(value: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(value)) throw new Error('Invalid result database identifier');
  return `"${value}"`;
}
export async function createResultTables(client: Client, { tenant = false } = {}): Promise<void> {
  const workspace = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const foreign = tenant
    ? 'FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id) ON DELETE CASCADE'
    : 'FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE';
  await client.query(`CREATE TABLE IF NOT EXISTS result_outbox(
    id UUID PRIMARY KEY, task_id TEXT NOT NULL, identity JSONB NOT NULL,
    token_hash TEXT NOT NULL CHECK(token_hash ~ '^[a-f0-9]{64}$'),
    payload TEXT, digest TEXT CHECK(digest ~ '^[a-f0-9]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    ready_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    CHECK((payload IS NULL)=(digest IS NULL)),
    CHECK(payload IS NULL OR octet_length(payload)<=${RESULT_BYTES_LIMIT})
    ${workspace},${foreign});
    ALTER TABLE result_outbox ADD COLUMN IF NOT EXISTS ready_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS result_outbox_pending ON result_outbox(id)
      WHERE digest IS NOT NULL AND delivered_at IS NULL;
    CREATE INDEX IF NOT EXISTS result_outbox_task ON result_outbox(task_id);
    REVOKE ALL ON result_outbox FROM PUBLIC;`);
}

/** Administrator maintenance only. Never grant table access to the Workflow writer. */
export async function provisionResultWriter(
  client: Client,
  { schema = 'public', role }: { schema?: string; role: string },
): Promise<void> {
  const namespace = resultIdentifier(schema),
    writer = resultIdentifier(role);
  const owner = await assertRestrictedResultRole(client, { schema, role });
  const [table] = (
    await client.query<{ owner: string; tenant: boolean }>(
      `SELECT
    pg_get_userbyid(c.relowner) AS owner, EXISTS(SELECT 1 FROM pg_attribute a
      WHERE a.attrelid=c.oid AND a.attname='workspace_id' AND NOT a.attisdropped) AS tenant
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$1 AND c.relname='result_outbox' AND c.relkind='r'`,
      [schema],
    )
  ).rows;
  if (!table || table.owner !== owner)
    throw new Error('Result writer provisioning requires the result table owner');
  const workspaceCheck = table.tenant
    ? "IF p_workspace IS NULL OR p_workspace='' THEN RAISE EXCEPTION 'Invalid result capability' USING ERRCODE='22023'; END IF; PERFORM pg_catalog.set_config('app.workspace_id',p_workspace,true);"
    : "IF p_workspace IS NOT NULL THEN RAISE EXCEPTION 'Invalid result capability' USING ERRCODE='22023'; END IF;";
  const workspaceMatch = table.tenant ? ' AND workspace_id=p_workspace' : '';
  const capability = `IF p_token IS NULL OR p_token !~ '^[a-f0-9]{64}$' THEN
      RAISE EXCEPTION 'Invalid result capability' USING ERRCODE='22023'; END IF;
    ${workspaceCheck}`;
  const filter = `id=p_id AND token_hash=pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token,'UTF8')),'hex')${workspaceMatch}`;
  const probe = `${namespace}.result_outbox_probe(uuid,text,text)`;
  const put = `${namespace}.result_outbox_put(uuid,text,text,text)`;
  await client.query(`
    CREATE OR REPLACE FUNCTION ${namespace}.result_outbox_probe(p_id uuid,p_token text,p_workspace text)
    RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $fn$
    BEGIN
      ${capability}
      IF NOT EXISTS(SELECT 1 FROM ${namespace}.result_outbox WHERE ${filter} AND (NOT (identity ? 'fileStorage') OR (digest IS NOT NULL AND identity->'fileStorage' ? 'legacyDigest'))) THEN
        RAISE EXCEPTION 'Invalid result capability' USING ERRCODE='22023';
      END IF;
      RETURN true;
    END $fn$;
    REVOKE ALL ON FUNCTION ${probe} FROM PUBLIC;
    CREATE OR REPLACE FUNCTION ${namespace}.result_outbox_put(p_id uuid,p_token text,p_workspace text,p_payload text)
    RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $fn$
    DECLARE previous text; calculated text; parsed json;
    BEGIN
      ${capability}
      SELECT digest INTO previous FROM ${namespace}.result_outbox WHERE ${filter} AND (NOT (identity ? 'fileStorage') OR (digest IS NOT NULL AND identity->'fileStorage' ? 'legacyDigest')) FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Invalid result capability' USING ERRCODE='22023'; END IF;
      IF p_payload IS NULL OR pg_catalog.octet_length(p_payload)>${RESULT_BYTES_LIMIT} THEN
        RAISE EXCEPTION 'Result payload exceeds storage limit' USING ERRCODE='22023'; END IF;
      BEGIN parsed:=p_payload::json;
      EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'Invalid result payload' USING ERRCODE='22023';
      END;
      IF pg_catalog.json_typeof(parsed)<>'object' THEN
        RAISE EXCEPTION 'Invalid result payload' USING ERRCODE='22023'; END IF;
      IF EXISTS(SELECT 1 FROM pg_catalog.json_object_keys(parsed) AS field
        WHERE field NOT IN ('stdout','stderr','exitCode','error','files','skills','outputs','outputCapture')) THEN
        RAISE EXCEPTION 'Invalid result fields' USING ERRCODE='22023'; END IF;
      calculated:=pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_payload,'UTF8')),'hex');
      IF previous IS NOT NULL THEN
        IF previous<>calculated THEN RAISE EXCEPTION 'Result is immutable' USING ERRCODE='22023'; END IF;
        RETURN previous;
      END IF;
      UPDATE ${namespace}.result_outbox SET payload=p_payload,digest=calculated,ready_at=pg_catalog.clock_timestamp() WHERE ${filter};
      RETURN calculated;
    END $fn$;
    REVOKE ALL ON FUNCTION ${put} FROM PUBLIC;
    GRANT USAGE ON SCHEMA ${namespace} TO ${writer};
    GRANT EXECUTE ON FUNCTION ${probe},${put} TO ${writer};
  `);
  await provisionFileResultWriter(client, { namespace, writer, capability, filter });
}

/** Only the six exact private outbox function signatures may already be executable. */
export async function assertRestrictedResultRole(
  client: Client,
  { schema, role }: { schema: string; role: string },
): Promise<string> {
  resultIdentifier(schema);
  resultIdentifier(role);
  const [roleInfo] = (
    await client.query<{
      oid: number;
      unsafe: boolean;
      owner: string;
    }>(
      `SELECT oid,(rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication) AS unsafe,
    current_user AS owner FROM pg_roles WHERE rolname=$1`,
      [role],
    )
  ).rows;
  if (!roleInfo || roleInfo.unsafe || roleInfo.owner === role)
    throw new Error('Result writer must be a separate unprivileged role');
  if (
    (await client.query('SELECT 1 FROM pg_auth_members WHERE member=$1', [roleInfo.oid])).rowCount
  )
    throw new Error('Result writer must not inherit other roles');
  const [privileges] = (
    await client.query<{ unsafe: boolean }>(
      `SELECT
    has_schema_privilege($1,$2,'CREATE') OR
    has_database_privilege($1,current_database(),'CREATE') OR EXISTS(
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$2 AND c.relkind IN ('r','p','v','m','f') AND
      has_table_privilege($1,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    ) OR EXISTS(
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname=$2 AND p.oid NOT IN (
        COALESCE(to_regprocedure(format('%I.result_outbox_probe(uuid,text,text)',$2))::oid,0),
        COALESCE(to_regprocedure(format('%I.result_outbox_put(uuid,text,text,text)',$2))::oid,0),
        COALESCE(to_regprocedure(format('%I.result_outbox_v2_probe(uuid,text,text,text)',$2))::oid,0),
        COALESCE(to_regprocedure(format('%I.result_outbox_v2_put(uuid,text,text,text,text)',$2))::oid,0),
        COALESCE(to_regprocedure(format('%I.recovery_payload_probe(uuid,text,text)',$2))::oid,0),
        COALESCE(to_regprocedure(format('%I.recovery_payload_put(uuid,text,text,text)',$2))::oid,0))
        AND has_function_privilege($1,p.oid,'EXECUTE')
    ) AS unsafe`,
      [role, schema],
    )
  ).rows;
  if (privileges.unsafe) throw new Error('Result writer already has unrelated database privileges');
  return roleInfo.owner;
}
