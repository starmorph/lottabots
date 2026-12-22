import { createHash, randomUUID } from 'node:crypto';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { ConnectionRecord, ConnectionScope, ConnectionStore } from '../connections/types.ts';
import type { OAuthTokens } from '../connections/oauth-tokens.ts';
import { ConnectionError } from '../connections/http.ts';
import type { VaultCipher } from '../vault/cipher.ts';

export const CONNECTION_CREDENTIAL_TABLE = 'connection_oauth_credentials';
export async function createConnectionCredentialTable(
  client: { query: (sql: string) => Promise<unknown> },
  { tenant = false } = {},
) {
  const scope = tenant
    ? ",workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)"
    : '';
  const foreign = tenant
    ? 'FOREIGN KEY(workspace_id,connection_id) REFERENCES connections(workspace_id,id) ON DELETE CASCADE'
    : 'FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE CASCADE';
  await client.query(`CREATE TABLE IF NOT EXISTS connection_oauth_credentials (
    connection_id TEXT PRIMARY KEY, version TEXT NOT NULL, ciphertext TEXT NOT NULL,
    refreshing BOOLEAN NOT NULL DEFAULT false, expires_at BIGINT NOT NULL, refresh_expires_at BIGINT${scope}, ${foreign}, CHECK(ciphertext LIKE 'vault:v%')
  )`);
}
const invalid = () =>
  new ConnectionError(
    'credential_storage_unavailable',
    'Encrypted connection storage is unavailable.',
  );
function binding(c: ConnectionRecord) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        c.pluginId,
        c.definitionId,
        c.endpoint,
        c.authProfile,
        c.issuer,
        c.clientId,
        c.scopes,
      ]),
    )
    .digest('hex');
}
function decode(value: unknown): OAuthTokens {
  if (
    !isRecord(value) ||
    typeof value.accessToken !== 'string' ||
    !value.accessToken ||
    value.accessToken.length > 32768 ||
    typeof value.expiresAt !== 'number' ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= 0 ||
    !Array.isArray(value.scopes) ||
    !value.scopes.every((v: unknown) => typeof v === 'string') ||
    (value.refreshToken !== undefined &&
      (typeof value.refreshToken !== 'string' ||
        !value.refreshToken ||
        value.refreshToken.length > 32768)) ||
    (value.refreshExpiresAt !== undefined &&
      (typeof value.refreshExpiresAt !== 'number' || !Number.isSafeInteger(value.refreshExpiresAt)))
  )
    throw invalid();
  return {
    accessToken: value.accessToken,
    expiresAt: value.expiresAt,
    scopes: value.scopes,
    ...(typeof value.refreshToken === 'string' ? { refreshToken: value.refreshToken } : {}),
    ...(typeof value.refreshExpiresAt === 'number'
      ? { refreshExpiresAt: value.refreshExpiresAt }
      : {}),
  };
}
/** Ciphertext only, separate from connection metadata and every browser/agent DTO.
 * Transit AAD binds ciphertext to the owner, connection, provider configuration and revision.
 * The caller supplies fresh authorization and generation checks inside each transaction. */
export class ConnectionCredentials {
  private store: ConnectionStore;
  private cipher: VaultCipher;
  private scope?: ConnectionScope;
  constructor(store: ConnectionStore, cipher: VaultCipher, scope?: ConnectionScope) {
    this.store = store;
    this.cipher = cipher;
    this.scope = scope;
    if (store.tenantScoped && (!scope || store.workspaceId !== scope.workspaceId)) throw invalid();
  }
  private context(c: ConnectionRecord, version: string) {
    return {
      workspaceId: this.scope?.workspaceId ?? 'local',
      botId: `connection-owner:${this.scope?.userId ?? 'local'}`,
      secretId: `oauth:${c.id}:${binding(c)}`,
      version,
    };
  }
  async available(id: string, now: number) {
    return (
      (
        await this.store.query(
          'SELECT connection_id FROM connection_oauth_credentials WHERE connection_id=$1 AND NOT refreshing AND (expires_at>$2 OR refresh_expires_at>$2)',
          [id, now],
        )
      ).length > 0
    );
  }
  async load(c: ConnectionRecord): Promise<{ version: string; tokens: OAuthTokens } | undefined> {
    const [row] = await this.store.query<{
      version: string;
      ciphertext: string;
      refreshing: boolean;
    }>(
      'SELECT version,ciphertext,refreshing FROM connection_oauth_credentials WHERE connection_id=$1',
      [c.id],
    );
    if (!row || row.refreshing) return;
    let bytes: Buffer | undefined;
    try {
      bytes = await this.cipher.open(row.ciphertext, this.context(c, row.version));
      const parsed: unknown = JSON.parse(bytes.toString());
      return { version: row.version, tokens: decode(parsed) };
    } catch {
      throw invalid();
    } finally {
      bytes?.fill(0);
    }
  }
  async save(c: ConnectionRecord, tokens: OAuthTokens, guard: () => Promise<void>) {
    const version = randomUUID();
    let ciphertext: string;
    try {
      ciphertext = await this.cipher.seal(JSON.stringify(decode(tokens)), this.context(c, version));
    } catch {
      throw invalid();
    }
    await this.store.transaction(async () => {
      await guard();
      await this.store.query(
        `INSERT INTO connection_oauth_credentials(connection_id,version,ciphertext,refreshing,expires_at,refresh_expires_at) VALUES ($1,$2,$3,false,$4,$5)
        ON CONFLICT(connection_id) DO UPDATE SET version=excluded.version,ciphertext=excluded.ciphertext,refreshing=false,expires_at=excluded.expires_at,refresh_expires_at=excluded.refresh_expires_at`,
        [
          c.id,
          version,
          ciphertext,
          tokens.expiresAt,
          tokens.refreshToken ? (tokens.refreshExpiresAt ?? Number.MAX_SAFE_INTEGER) : null,
        ],
      );
      await guard();
    });
    return version;
  }
  async remove(id: string, version?: string) {
    await this.store.query(
      'DELETE FROM connection_oauth_credentials WHERE connection_id=$1 AND ($2::text IS NULL OR version=$2)',
      [id, version ?? null],
    );
  }
  /** Consume before exchanging a rotating refresh token. A crash or uncertain response
   * requires reconnect; neither a restart nor a concurrent caller may replay it. */
  async claimRefresh(id: string, version: string, guard: () => Promise<void>) {
    return this.store.transaction(async () => {
      await guard();
      return (
        (
          await this.store.query(
            'UPDATE connection_oauth_credentials SET refreshing=true WHERE connection_id=$1 AND version=$2 AND NOT refreshing RETURNING connection_id',
            [id, version],
          )
        ).length === 1
      );
    });
  }
}
