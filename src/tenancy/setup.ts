import { record } from '../../shared/contracts/validation.ts';
import pg from 'pg';
import { identifier } from './schema.ts';
import { validateTenantDatabase } from './validation.ts';
import { createOidcIdentity } from '../identity/oidc.ts';
import { createRenderOktaIdentity, RENDER_OKTA_ISSUER } from '../identity/render-okta.ts';
import { guardedFetch, readJson, publicEndpoint } from '../connections/http.ts';

/** Uses the runtime login, a read-only transaction and no owner lock. No secrets
 * or private content appear in the report. Does not activate or provision users. */
export async function inspectTenantSetup(
  runtimeUrl: string,
  {
    schema = 'public',
    mode = 'oidc',
    issuer,
    clientId,
    clientSecret,
    appUrl,
    subject,
    discover = false,
    fetch,
  }: {
    schema?: string;
    mode?: string;
    issuer?: string;
    clientId?: string;
    clientSecret?: string;
    appUrl?: string;
    subject?: string;
    discover?: boolean;
    fetch?: typeof guardedFetch;
  } = {},
) {
  const checks: ({ name: string; ok: boolean } & Record<string, unknown>)[] = [],
    add = (name: string, ok: boolean, details = {}) => checks.push({ name, ok, ...details });
  if (mode === 'render-okta') issuer = RENDER_OKTA_ISSUER;
  let redirectUri;
  try {
    const url = new URL(publicEndpoint(appUrl || ''));
    if (url.pathname !== '/') throw new Error();
    redirectUri = `${url.origin}${mode === 'render-okta' ? '/oauth2/callback' : '/api/auth/callback'}`;
    add('public_callback', true, { redirectUri });
  } catch {
    add('public_callback', false);
  }
  let identity;
  try {
    const common = {
      clientId: clientId || '',
      authorizeIdentity: async () => {
        throw new Error('Setup checks never sign users in');
      },
      ...(fetch ? { fetch } : {}),
    };
    if (mode === 'render-okta') {
      identity = createRenderOktaIdentity(common);
      add('render_okta_configuration', true, { issuer, clientIdConfigured: true });
      if (discover) {
        try {
          const response = await (fetch || guardedFetch)(`${issuer}/oauth2/v1/keys`, {
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
          });
          if (response.status !== 200 || response.redirected) {
            await response.body?.cancel();
            throw new Error();
          }
          const keys = record(await readJson(response, { maxBytes: 256_000 }));
          if (
            !Array.isArray(keys.keys) ||
            !keys.keys.some((value: unknown) => {
              const key = record(value);
              return key.kty === 'RSA' && key.kid && key.n && key.e;
            })
          )
            throw new Error();
          add('render_okta_public_keys', true);
        } catch {
          add('render_okta_public_keys', false);
        }
      }
    } else if (mode === 'oidc') {
      identity = createOidcIdentity({
        issuer: issuer || '',
        clientSecret,
        redirectUri: redirectUri || '',
        ...common,
      });
      add('oidc_configuration', true);
      if (discover) {
        try {
          await identity.beginLogin();
          add('oidc_discovery', true, {
            publicClient: !clientSecret,
            pkce: 'S256',
            idTokenAlgorithm: 'RS256',
          });
        } catch {
          add('oidc_discovery', false, {
            reason:
              'Provider discovery must match issuer and support configured client authentication, code flow, S256 PKCE and RS256',
          });
        }
      }
    } else throw new Error();
  } catch {
    add('identity_configuration', false);
  } finally {
    identity?.close();
  }
  let client;
  try {
    identifier(schema);
    if (!runtimeUrl) throw new Error();
    client = new pg.Client({
      connectionString: runtimeUrl,
      options: `-c search_path=${schema},pg_catalog`,
      application_name: 'render-bots-setup-check',
      connectionTimeoutMillis: 5000,
    });
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const database = await validateTenantDatabase(client, schema);
    add('database_isolation', true, database);
    const row = (
      await client.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM tenant_identities i JOIN tenant_users u ON u.id=i.user_id JOIN tenant_memberships m ON m.user_id=u.id JOIN tenant_workspaces w ON w.id=m.workspace_id WHERE i.issuer=$1 AND u.active AND m.active AND w.active`,
        [issuer],
      )
    ).rows[0];
    add('provisioned_users', row.count > 0, { count: row.count });
    if (subject !== undefined) {
      const found = await client.query(
        `SELECT 1 FROM tenant_identities i JOIN tenant_users u ON u.id=i.user_id JOIN tenant_memberships m ON m.user_id=u.id JOIN tenant_workspaces w ON w.id=m.workspace_id WHERE i.issuer=$1 AND i.subject=$2 AND u.active AND m.active AND w.active`,
        [issuer, subject],
      );
      add('requested_identity', found.rowCount === 1);
    }
    await client.query('COMMIT');
  } catch {
    add('database_isolation', false, {
      reason:
        'Check runtime URL, schema version, nonowner role, forced row policies and read-only control grants',
    });
  } finally {
    await client?.query('ROLLBACK').catch(() => {});
    await client?.end().catch(() => {});
  }
  return {
    ok: checks.every((check) => check.ok),
    checks,
    liveSignInVerified: false,
    executionInvoked: false,
    ...(mode === 'render-okta'
      ? { platformProxyVerified: false, officialWorkspaceVerified: false }
      : {}),
  };
}
