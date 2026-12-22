import type { Client } from 'pg';
import { RECOVERY_PAYLOAD_BYTES_LIMIT } from '../../shared/contracts/recovery-payload.ts';
import { assertRestrictedResultRole, resultIdentifier } from './schema.ts';

export const RECOVERY_PAYLOAD_TABLES = ['recovery_payloads'];
export async function createRecoveryPayloadTables(
  client: Client,
  { tenant = false } = {},
): Promise<void> {
  const workspace = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const foreign = tenant
    ? 'FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id) ON DELETE CASCADE'
    : 'FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE';
  await client.query(`CREATE TABLE IF NOT EXISTS recovery_payloads(
    id UUID PRIMARY KEY,task_id TEXT NOT NULL,identity JSONB NOT NULL,
    token_hash TEXT NOT NULL CHECK(token_hash ~ '^[a-f0-9]{64}$'),
    digest TEXT NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),
    payload_bytes INTEGER NOT NULL CHECK(payload_bytes BETWEEN 1 AND ${RECOVERY_PAYLOAD_BYTES_LIMIT}),
    payload_phase TEXT NOT NULL CHECK(payload_phase IN ('begin','complete','checkpoint')),
    payload TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    ready_at TIMESTAMPTZ,applied_at TIMESTAMPTZ,
    CHECK(payload IS NULL OR octet_length(payload)=payload_bytes)
    ${workspace},${foreign});
    CREATE INDEX IF NOT EXISTS recovery_payloads_task ON recovery_payloads(task_id);
    CREATE INDEX IF NOT EXISTS recovery_payloads_pending ON recovery_payloads(id)
      WHERE payload IS NOT NULL AND applied_at IS NULL AND payload_phase IN ('complete','checkpoint');
    REVOKE ALL ON recovery_payloads FROM PUBLIC;`);
}
/** Explicit administrator provisioning, sharing the existing write-only Workflow role. */
export async function provisionRecoveryPayloadWriter(
  client: Client,
  { schema = 'public', role }: { schema?: string; role: string },
): Promise<void> {
  const namespace = resultIdentifier(schema),
    writer = resultIdentifier(role);
  const owner = await assertRestrictedResultRole(client, { schema, role });
  const [table] = (
    await client.query<{ owner: string; tenant: boolean }>(
      `SELECT pg_get_userbyid(c.relowner) AS owner,
    EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='workspace_id' AND NOT a.attisdropped) AS tenant
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$1 AND c.relname='recovery_payloads' AND c.relkind='r'`,
      [schema],
    )
  ).rows;
  if (!table || table.owner !== owner)
    throw new Error('Recovery payload provisioning requires the table owner');
  const workspace = table.tenant
    ? "IF p_workspace IS NULL OR p_workspace='' THEN RAISE EXCEPTION 'Invalid recovery payload capability' USING ERRCODE='22023'; END IF; PERFORM pg_catalog.set_config('app.workspace_id',p_workspace,true);"
    : "IF p_workspace IS NOT NULL THEN RAISE EXCEPTION 'Invalid recovery payload capability' USING ERRCODE='22023'; END IF;";
  const capability = `IF p_token IS NULL OR p_token !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid recovery payload capability' USING ERRCODE='22023'; END IF; ${workspace}`;
  const filter = `id=p_id AND token_hash=pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token,'UTF8')),'hex')${table.tenant ? ' AND workspace_id=p_workspace' : ''}`;
  const probe = `${namespace}.recovery_payload_probe(uuid,text,text)`,
    put = `${namespace}.recovery_payload_put(uuid,text,text,text)`;
  await client.query(`
    CREATE OR REPLACE FUNCTION ${namespace}.recovery_payload_probe(p_id uuid,p_token text,p_workspace text)
    RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $fn$
    BEGIN
      ${capability}
      IF NOT EXISTS(SELECT 1 FROM ${namespace}.recovery_payloads WHERE ${filter}) THEN
        RAISE EXCEPTION 'Invalid recovery payload capability' USING ERRCODE='22023'; END IF;
      RETURN true;
    END $fn$;
    REVOKE ALL ON FUNCTION ${probe} FROM PUBLIC;
    CREATE OR REPLACE FUNCTION ${namespace}.recovery_payload_put(p_id uuid,p_token text,p_workspace text,p_payload text)
    RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $fn$
    DECLARE expected record; calculated text; parsed json;
    BEGIN
      ${capability}
      SELECT digest,payload_bytes,payload_phase,payload IS NOT NULL AS ready INTO expected
        FROM ${namespace}.recovery_payloads WHERE ${filter} FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recovery payload capability' USING ERRCODE='22023'; END IF;
      IF p_payload IS NULL OR pg_catalog.octet_length(p_payload)<>expected.payload_bytes THEN
        RAISE EXCEPTION 'Recovery payload size changed' USING ERRCODE='22023'; END IF;
      calculated:=pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_payload,'UTF8')),'hex');
      IF calculated<>expected.digest THEN RAISE EXCEPTION 'Recovery payload digest changed' USING ERRCODE='22023'; END IF;
      BEGIN parsed:=p_payload::json;
      EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'Invalid recovery payload JSON' USING ERRCODE='22023'; END;
      IF pg_catalog.json_typeof(parsed)<>'object' OR parsed->>'phase' IS DISTINCT FROM expected.payload_phase THEN
        RAISE EXCEPTION 'Recovery payload phase changed' USING ERRCODE='22023'; END IF;
      IF NOT expected.ready THEN
        UPDATE ${namespace}.recovery_payloads SET payload=p_payload,ready_at=pg_catalog.clock_timestamp() WHERE ${filter};
      END IF;
      RETURN calculated;
    END $fn$;
    REVOKE ALL ON FUNCTION ${put} FROM PUBLIC;
    GRANT USAGE ON SCHEMA ${namespace} TO ${writer};
    GRANT EXECUTE ON FUNCTION ${probe},${put} TO ${writer};
  `);
}
