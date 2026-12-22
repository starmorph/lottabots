import type { Client } from 'pg';
import { RESULT_BYTES_LIMIT } from '../../shared/contracts/result-outbox.ts';

/** Called only by the administrator after role and table ownership validation. */
export async function provisionFileResultWriter(
  client: Client,
  {
    namespace,
    writer,
    capability,
    filter,
  }: { namespace: string; writer: string; capability: string; filter: string },
) {
  const pinned = `${filter} AND identity->'fileStorage'->>'version'='2'
    AND identity->'fileStorage'->>'location'=p_location AND NOT (identity->'fileStorage' ? 'legacyDigest')`;
  const probe = `${namespace}.result_outbox_v2_probe(uuid,text,text,text)`;
  const put = `${namespace}.result_outbox_v2_put(uuid,text,text,text,text)`;
  await client.query(`
    CREATE OR REPLACE FUNCTION ${namespace}.result_outbox_v2_probe(p_id uuid,p_token text,p_workspace text,p_location text)
    RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $fn$
    BEGIN
      ${capability}
      IF p_location IS NULL OR NOT EXISTS(SELECT 1 FROM ${namespace}.result_outbox WHERE ${pinned}) THEN
        RAISE EXCEPTION 'Invalid result capability' USING ERRCODE='22023'; END IF;
      RETURN true;
    END $fn$;
    REVOKE ALL ON FUNCTION ${probe} FROM PUBLIC;
    CREATE OR REPLACE FUNCTION ${namespace}.result_outbox_v2_put(p_id uuid,p_token text,p_workspace text,p_location text,p_payload text)
    RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $fn$
    DECLARE previous text; calculated text; parsed json; bundle json; expected_key text;
    BEGIN
      ${capability}
      SELECT digest INTO previous FROM ${namespace}.result_outbox WHERE ${pinned} FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Invalid result capability' USING ERRCODE='22023'; END IF;
      IF p_payload IS NULL OR pg_catalog.octet_length(p_payload)>${RESULT_BYTES_LIMIT} THEN
        RAISE EXCEPTION 'Result payload exceeds storage limit' USING ERRCODE='22023'; END IF;
      BEGIN parsed:=p_payload::json;
      EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'Invalid result payload' USING ERRCODE='22023'; END;
      IF pg_catalog.json_typeof(parsed) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'Invalid result payload' USING ERRCODE='22023'; END IF;
      IF EXISTS(SELECT 1 FROM pg_catalog.json_object_keys(parsed) AS field
        WHERE field NOT IN ('stdout','stderr','exitCode','error','outputCapture','fileBundle')) OR
        (SELECT count(*) FROM pg_catalog.json_object_keys(parsed))<>(SELECT count(DISTINCT field) FROM pg_catalog.json_object_keys(parsed) AS field) THEN
        RAISE EXCEPTION 'Invalid result fields' USING ERRCODE='22023'; END IF;
      bundle:=parsed->'fileBundle';
      IF bundle IS NULL OR pg_catalog.json_typeof(bundle) NOT IN ('null','object') THEN
        RAISE EXCEPTION 'Invalid result file reference' USING ERRCODE='22023'; END IF;
      IF pg_catalog.json_typeof(bundle)='object' THEN
        expected_key:='result-files/' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(COALESCE(pg_catalog.to_json(p_workspace)::text,'null'),'UTF8')),'hex') || '/' || p_id::text || '/' || (bundle->>'sha256');
        IF (SELECT count(*) FROM pg_catalog.json_object_keys(bundle))<>5 OR
          EXISTS(SELECT 1 FROM pg_catalog.json_object_keys(bundle) AS field WHERE field NOT IN ('version','location','key','bytes','sha256')) OR
          pg_catalog.json_typeof(bundle->'version') IS DISTINCT FROM 'number' OR bundle->>'version' IS DISTINCT FROM '1' OR
          pg_catalog.json_typeof(bundle->'location') IS DISTINCT FROM 'string' OR bundle->>'location' IS DISTINCT FROM p_location OR
          pg_catalog.json_typeof(bundle->'sha256') IS DISTINCT FROM 'string' OR (bundle->>'sha256') !~ '^[a-f0-9]{64}$' OR
          pg_catalog.json_typeof(bundle->'key') IS DISTINCT FROM 'string' OR bundle->>'key' IS DISTINCT FROM expected_key OR
          pg_catalog.json_typeof(bundle->'bytes') IS DISTINCT FROM 'number' OR (bundle->>'bytes') !~ '^[0-9]+$' OR
          (bundle->>'bytes')::numeric < 2 OR (bundle->>'bytes')::numeric > ${RESULT_BYTES_LIMIT} THEN
          RAISE EXCEPTION 'Invalid result file reference' USING ERRCODE='22023'; END IF;
      END IF;
      calculated:=pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_payload,'UTF8')),'hex');
      IF previous IS NOT NULL THEN
        IF previous<>calculated THEN RAISE EXCEPTION 'Result is immutable' USING ERRCODE='22023'; END IF;
        RETURN previous;
      END IF;
      UPDATE ${namespace}.result_outbox SET payload=p_payload,digest=calculated,ready_at=pg_catalog.clock_timestamp() WHERE ${pinned};
      RETURN calculated;
    END $fn$;
    REVOKE ALL ON FUNCTION ${put} FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION ${probe},${put} TO ${writer};
  `);
}
