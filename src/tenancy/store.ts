import { claimOwnership, ownershipConflictMessage, type Ownership } from '../hosted/ownership.ts';
import { randomUUID } from 'node:crypto';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { record } from '../../shared/contracts/validation.ts';
import pg, { type Client } from 'pg';
import { TenantTransactions } from './transactions.ts';
import { membershipChannel, wakeWorkspace } from './activity.ts';
import { Store } from '../store.ts';
import { initializeTenantStarterBots } from '../storage/starter-bots.ts';
import type { ArtifactObjects } from '../storage/artifact-objects.ts';
import { identifier } from './schema.ts';
import { validateTenantDatabase } from './validation.ts';
import { tenantContext } from './capability.ts';
import type { MultiplayerCompany, MultiplayerPerson } from '../../shared/contracts/multiplayer.ts';

export type CompanyIdentity = {
  scope: Authorization;
  user: MultiplayerPerson;
  company: MultiplayerCompany;
};

const contextColumns =
  'm.user_id AS "userId",m.workspace_id AS "workspaceId",m.authorization_version::integer AS "authorizationVersion"';
const contextJoin =
  'FROM tenant_memberships m JOIN tenant_users u ON u.id=m.user_id JOIN tenant_workspaces w ON w.id=m.workspace_id';
const active = 'm.active AND u.active AND w.active';
const forbidden = () => new Error('Bot Hub access denied');
export class TenancyStore {
  artifactObjects?: ArtifactObjects;
  declare ownership: Ownership;
  #client: Client;
  #transactions: TenantTransactions;
  #stores = new Map<string, ScopedStore>();
  #onActivity?: (id: string | null) => void;
  observeActivity(listener: (id: string | null) => void) {
    this.#onActivity = listener;
    return () => {
      if (this.#onActivity === listener) this.#onActivity = undefined;
    };
  }
  notifyConversation(
    ids: readonly string[],
    companyId: string,
    update: import('../../shared/contracts/live-changes.ts').ConversationChange,
  ) {
    for (const id of ids) this.#stores.get(id)?.changes.publish({ companyId, update });
  }
  wake(id: string) {
    const store = this.#stores.get(id);
    if (store) wakeWorkspace(store);
  }
  closed = false;
  failure: Error | null = null;
  constructor(client: Client, config: pg.PoolConfig) {
    this.#client = client;
    this.#transactions = new TenantTransactions(
      config,
      () => !this.closed && !this.failure,
      (error) => {
        this.failure = error;
      },
      (workspaceId) => {
        this.wake(workspaceId);
        this.#onActivity?.(workspaceId);
      },
      (workspaceId, topic) => this.#stores.get(workspaceId)?.changes.publish(topic),
    );
    this.closed = false;
    this.failure = null;
  }
  static async open(
    runtimeUrl: string,
    {
      schema = 'public',
      ownerId = randomUUID(),
      artifactObjects,
    }: { schema?: string; ownerId?: string; artifactObjects?: ArtifactObjects } = {},
  ) {
    identifier(schema);
    if (!runtimeUrl) throw new Error('Tenant runtime database URL is required');
    const connection = {
      connectionString: runtimeUrl,
      options: `-c search_path=${schema},pg_catalog`,
      application_name: 'render-bots-tenants',
      connectionTimeoutMillis: 5000,
    };
    const client = new pg.Client(connection);
    const store = new TenancyStore(client, connection);
    store.artifactObjects = artifactObjects;
    client.on('error', (error) => {
      store.failure = error;
    });
    try {
      await client.connect();
      await validateTenantDatabase(client, schema);
      // The ownership connection is dedicated and already fails closed on loss.
      // No identity, permissions or work payload is accepted from a notification.
      const channel = membershipChannel(schema);
      client.on('notification', (event) => {
        if (event.channel === channel) {
          store.#onActivity?.(null);
          for (const workspace of store.#stores.values()) workspace.changes.publish('access');
        }
      });
      await client.query(`LISTEN ${identifier(channel)}`);
      const lock = (
        await client.query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended(current_database() || '.' || current_schema(),0)) AS acquired",
        )
      ).rows[0];
      if (!lock.acquired) throw new Error(ownershipConflictMessage);
      store.ownership = await claimOwnership(client, ownerId);
      return store;
    } catch (error) {
      await store.close().catch(() => {});
      throw error;
    }
  }
  async #transaction<T>(workspaceId: string | null, fn: () => Promise<T>): Promise<T> {
    try {
      return await this.#transactions.run(workspaceId, fn);
    } catch (error) {
      const details = record(error);
      if (workspaceId !== null && details.severity && details.code)
        throw Object.assign(new Error('Workspace data operation failed'), { code: details.code });
      throw error;
    }
  }
  async #control<Row extends pg.QueryResultRow = Authorization>(
    sql: string,
    values: unknown[] = [],
  ) {
    return this.#transaction(
      null,
      async () => (await this.#transactions.query<Row>(sql, values)).rows,
    );
  }
  // For a verified returning token, resolve the identity again under the current
  // membership and company locks without running first-login initialization.
  async resolveActiveSession(claims: { issuer: string; subject: string }, includeCompany: boolean) {
    return this.#transaction(null, async () => {
      const scope = await this.resolveIdentity(claims);
      // companyIdentity also locks and validates the workspace membership/version.
      if (includeCompany)
        return { ...scope, companyId: (await this.companyIdentity(scope))?.company.id };
      return this.assertMembership(scope);
    });
  }
  async resolveIdentity({ issuer, subject }: { issuer?: string; subject?: string } = {}) {
    if (typeof issuer !== 'string' || typeof subject !== 'string' || !issuer || !subject)
      throw forbidden();
    const rows = await this.#control(
      `SELECT ${contextColumns} ${contextJoin} JOIN tenant_identities i ON i.user_id=u.id WHERE i.issuer=$1 AND i.subject=$2 AND ${active}`,
      [issuer, subject],
    );
    if (rows.length !== 1) throw forbidden();
    return Object.freeze(rows[0]);
  }
  /** Called only after the Okta adapter verifies this app's token and userinfo. */
  async onboardOktaIdentity({
    issuer,
    subject,
    displayName,
  }: {
    issuer: string;
    subject: string;
    displayName?: string;
  }) {
    if (
      issuer !== 'https://proxy-issuer.example' ||
      !subject.trim() ||
      subject.length > 512 ||
      subject.includes('\0')
    )
      throw forbidden();
    const name =
      typeof displayName === 'string' &&
      displayName.trim() &&
      displayName.length <= 100 &&
      !displayName.includes('\0')
        ? displayName.trim()
        : 'Render user';
    const rows = await this.#control('SELECT * FROM onboard_render_okta($1,$2)', [subject, name]);
    if (rows.length !== 1) throw forbidden();
    const scope = Object.freeze(rows[0]);
    await initializeTenantStarterBots(this.scopedStore(scope.workspaceId), scope);
    return scope;
  }
  async assertMembership(context: Authorization | undefined) {
    if (
      !context ||
      typeof context.userId !== 'string' ||
      typeof context.workspaceId !== 'string' ||
      !Number.isSafeInteger(context.authorizationVersion) ||
      context.authorizationVersion < 1
    )
      throw forbidden();
    const workspaceId = this.#transactions.workspaceId;
    if (workspaceId !== undefined && workspaceId !== null && workspaceId !== context.workspaceId)
      throw forbidden();
    return this.#transaction(null, async () => {
      // Revocation takes the matching exclusive lock. When called inside an effect
      // transaction, its authorization cannot be revoked halfway through the write.
      await this.#transactions.query(
        'SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',
        [`membership:${context.userId}:${context.workspaceId}`],
      );
      const rows = await this.#control(
        `SELECT ${contextColumns} ${contextJoin} WHERE m.user_id=$1 AND m.workspace_id=$2 AND m.authorization_version=$3 AND ${active}`,
        [context.userId, context.workspaceId, context.authorizationVersion],
      );
      if (rows.length !== 1) throw forbidden();
      return Object.freeze(rows[0]);
    });
  }
  async resolveSlackIdentity(teamId: string, slackUserId: string) {
    const rows = await this.#control('SELECT * FROM resolve_slack_account($1,$2)', [
      teamId,
      slackUserId,
    ]);
    return rows.length === 1 ? rows[0] : null;
  }
  async listActiveWorkspaces(ids?: string[]) {
    if (ids) {
      if (!ids.length) return [];
      return this.#control(
        `SELECT ${contextColumns} ${contextJoin} WHERE ${active} AND w.id=ANY($1::text[]) ORDER BY m.workspace_id`,
        [ids],
      );
    }
    return this.#control(
      `SELECT ${contextColumns} ${contextJoin} WHERE ${active} ORDER BY m.workspace_id`,
    );
  }
  async sessionProfile(context: Authorization) {
    return this.#transaction(null, async () => {
      await this.assertMembership(context);
      const [user] = await this.#control<{ id: string; label: string }>(
        'SELECT id,display_name AS label FROM tenant_users WHERE id=$1',
        [context.userId],
      );
      if (!user) throw forbidden();
      return {
        user,
        workspaceId: context.workspaceId,
        authorizationVersion: context.authorizationVersion,
      };
    });
  }
  /** Cross-workspace collaboration only. Its service separately enforces publication/thread
   * access before selecting another owner's RLS scope. Ordinary callers use assertMembership. */
  async assertCollaborationMembership(input: Authorization): Promise<Authorization> {
    const context = tenantContext(input);
    return this.#transaction(null, async () => {
      await this.#transactions.query(
        'SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',
        [`membership:${context.userId}:${context.workspaceId}`],
      );
      const rows = await this.#control(
        `SELECT ${contextColumns} ${contextJoin} WHERE m.user_id=$1 AND m.workspace_id=$2 AND m.authorization_version=$3 AND ${active}`,
        [context.userId, context.workspaceId, context.authorizationVersion],
      );
      if (rows.length !== 1) throw forbidden();
      return Object.freeze(rows[0]);
    });
  }
  async companyIdentity(context: Authorization): Promise<CompanyIdentity | null> {
    return this.#transaction(null, async () => {
      await this.assertCollaborationMembership(context);
      await this.#transactions.query(
        'SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',
        [`multiplayer-company:${context.userId}`],
      );
      const [row] = await this.#control<{
        id: string;
        label: string;
        company_id: string;
        company_name: string;
      }>(
        `SELECT u.id,u.display_name AS label,c.id AS company_id,c.name AS company_name
         FROM tenant_company_memberships cm JOIN tenant_companies c ON c.id=cm.company_id
         JOIN tenant_users u ON u.id=cm.user_id
         WHERE cm.user_id=$1 AND cm.workspace_id=$2 AND cm.active AND c.active AND u.active`,
        [context.userId, context.workspaceId],
      );
      return row
        ? {
            scope: context,
            user: { id: row.id, label: row.label },
            company: { id: row.company_id, name: row.company_name },
          }
        : null;
    });
  }
  async companyPeople(context: Authorization, query = ''): Promise<CompanyIdentity[]> {
    const identity = await this.companyIdentity(context);
    if (!identity) return [];
    const rows = await this.#control<Authorization & { label: string }>(
      `SELECT ${contextColumns},u.display_name AS label ${contextJoin}
       JOIN tenant_company_memberships cm ON cm.user_id=u.id AND cm.workspace_id=w.id
       WHERE ${active} AND cm.active AND cm.company_id=$1 AND position(lower($2) in lower(u.display_name))>0
       ORDER BY u.display_name,u.id LIMIT 200`,
      [identity.company.id, query.slice(0, 100)],
    );
    return rows.map((row) => ({
      scope: {
        userId: row.userId,
        workspaceId: row.workspaceId,
        authorizationVersion: row.authorizationVersion,
      },
      user: { id: row.userId, label: row.label },
      company: identity.company,
    }));
  }
  async companyMember(context: Authorization, userId: string): Promise<CompanyIdentity | null> {
    const identity = await this.companyIdentity(context);
    if (!identity) return null;
    const [row] = await this.#control<Authorization & { label: string }>(
      `SELECT ${contextColumns},u.display_name AS label ${contextJoin}
       JOIN tenant_company_memberships cm ON cm.user_id=u.id AND cm.workspace_id=w.id
       WHERE ${active} AND cm.active AND cm.company_id=$1 AND u.id=$2`,
      [identity.company.id, userId],
    );
    return row
      ? {
          scope: {
            userId: row.userId,
            workspaceId: row.workspaceId,
            authorizationVersion: row.authorizationVersion,
          },
          user: { id: row.userId, label: row.label },
          company: identity.company,
        }
      : null;
  }
  async companyWorkspaceOwner(
    context: Authorization,
    workspaceId: string,
  ): Promise<CompanyIdentity | null> {
    const [row] = await this.#control<{ owner_user_id: string }>(
      'SELECT owner_user_id FROM tenant_workspaces WHERE id=$1 AND active',
      [workspaceId],
    );
    return row ? this.companyMember(context, row.owner_user_id) : null;
  }
  /** Trusted cleanup inventory only. These records do not authorize user work. */
  async listWorkspaces() {
    return this.#control<Authorization & { active: boolean }>(
      `SELECT ${contextColumns},(${active}) AS active ${contextJoin} ORDER BY m.workspace_id`,
    );
  }
  scopedStore(workspaceId: string) {
    if (typeof workspaceId !== 'string' || !/^ws_[a-f0-9-]{36}$/.test(workspaceId))
      throw forbidden();
    if (!this.#stores.has(workspaceId) || this.#stores.get(workspaceId)!.closed)
      this.#stores.set(workspaceId, new ScopedStore(this, workspaceId));
    return this.#stores.get(workspaceId)!;
  }
  transaction<T>(workspaceId: string, fn: () => Promise<T>) {
    return this.#transaction(workspaceId, fn);
  }
  async query<Row extends pg.QueryResultRow = Record<string, unknown>>(
    workspaceId: string,
    sql: string,
    values: unknown[] = [],
  ): Promise<Row[]> {
    return this.#transaction(workspaceId, async () => {
      try {
        return (await this.#transactions.query<Row>(sql, values)).rows;
      } catch (error) {
        // Constraint errors can reveal another tenant's values in DETAIL. Never
        // attach the database error or its query/parameters to browser-visible errors.
        throw Object.assign(new Error('Workspace data operation failed'), {
          code: record(error).code,
        });
      }
    });
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.#transactions.close();
    await this.#client.end();
  }
}

class ScopedStore extends Store {
  #owner: TenancyStore;
  #closed = false;
  declare workspaceId: string;
  constructor(owner: TenancyStore, workspaceId: string) {
    super(null);
    this.artifactObjects = owner.artifactObjects;
    this.#owner = owner;
    Object.defineProperties(this, {
      workspaceId: { value: workspaceId, enumerable: true },
      tenantScoped: { value: true, enumerable: true },
    });
  }
  get failure() {
    return this.#owner.failure;
  }
  get closed() {
    return this.#closed || this.#owner.closed;
  }
  transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Workspace store closed');
    return this.#owner.transaction(this.workspaceId, fn);
  }
  query<Row extends pg.QueryResultRow = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ): Promise<Row[]> {
    if (this.closed) throw new Error('Workspace store closed');
    return this.#owner.query<Row>(this.workspaceId, sql, values);
  }
  assertMembership(context: Authorization | undefined) {
    return this.#owner.assertMembership(context);
  }
  async close() {
    this.#closed = true;
  }
}
