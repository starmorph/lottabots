import type { Client } from 'pg';
import { identifier, inSchema } from '../../src/tenancy/schema.ts';

/** Narrow maintenance-installed capability. Runtime still cannot write control tables.
 * Only the verified Render Okta adapter may call this after authenticating this app.
 * Existing identities, including revoked identities, can never claim a new workspace.
 */
async function createOktaOnboarding(
  client: Client,
  schema: string,
  runtimeRole: string,
  { withCompany = false } = {},
) {
  const namespace = identifier(schema);
  const signature = `${namespace}.onboard_render_okta(text,text)`;
  await client.query(`
    CREATE OR REPLACE FUNCTION ${namespace}.onboard_render_okta(p_subject text,p_name text)
    RETURNS TABLE("userId" text,"workspaceId" text,"authorizationVersion" integer)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    DECLARE found_user text; new_workspace text;
    BEGIN
      IF p_subject IS NULL OR length(btrim(p_subject))=0 OR length(p_subject)>512
        OR p_name IS NULL OR length(btrim(p_name))=0 OR length(p_name)>100 THEN
        RAISE EXCEPTION 'Invalid identity' USING ERRCODE='22023';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended('identity:https://proxy-issuer.example:'||p_subject,0));
      SELECT i.user_id INTO found_user FROM ${namespace}.tenant_identities i
        WHERE i.issuer='https://proxy-issuer.example' AND i.subject=p_subject;
      IF found_user IS NULL THEN
        found_user:='usr_'||gen_random_uuid()::text;
        new_workspace:='ws_'||gen_random_uuid()::text;
        INSERT INTO ${namespace}.tenant_users(id,display_name) VALUES(found_user,p_name);
        INSERT INTO ${namespace}.tenant_identities(issuer,subject,user_id)
          VALUES('https://proxy-issuer.example',p_subject,found_user);
        INSERT INTO ${namespace}.tenant_workspaces(id,owner_user_id) VALUES(new_workspace,found_user);
        INSERT INTO ${namespace}.tenant_memberships(user_id,workspace_id) VALUES(found_user,new_workspace);
        ${
          withCompany
            ? `INSERT INTO ${namespace}.tenant_company_memberships(user_id,workspace_id,company_id)
          VALUES(found_user,new_workspace,'fixture');`
            : ''
        }
      END IF;
      RETURN QUERY SELECT m.user_id,m.workspace_id,m.authorization_version::integer
        FROM ${namespace}.tenant_memberships m
        JOIN ${namespace}.tenant_users u ON u.id=m.user_id
        JOIN ${namespace}.tenant_workspaces w ON w.id=m.workspace_id
        WHERE m.user_id=found_user AND m.active AND u.active AND w.active;
      IF NOT FOUND THEN RAISE EXCEPTION 'Bot Hub access denied' USING ERRCODE='42501'; END IF;
    END $fn$;
    REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION ${signature} TO ${identifier(runtimeRole)};
  `);
}

// Exercise the legacy proxy adapter with synthetic data only. Hosted installations
// use administrator-provisioned identities and have no self-enrollment grant.
export async function installProxyFixture(client: Client, schema: string, role: string) {
  await client.query('BEGIN');
  try {
    await inSchema(client, schema);
    await client.query(
      "INSERT INTO tenant_companies(id,name) VALUES('fixture','Example') ON CONFLICT DO NOTHING",
    );
    await createOktaOnboarding(client, schema, role, { withCompany: true });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
