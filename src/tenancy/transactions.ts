import type { WorkspaceTopic } from '../../shared/contracts/live-changes.ts';
import { noteChange } from '../storage/live-changes.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

type Scope = {
  active: boolean;
  workspaceId: string | null;
  client: pg.PoolClient;
  wakeMaintenance: boolean;
  changes: Set<WorkspaceTopic>;
};
/** Serialize one workspace's in-memory transitions, not unrelated workspaces.
 * The ownership advisory lock stays on a separate, dedicated connection.
 */
export class TenantTransactions {
  private scope = new AsyncLocalStorage<Scope>();
  private tails = new Map<string | null, Promise<void>>();
  private pool: pg.Pool;
  private readonly onCommit?: (workspaceId: string, topic: WorkspaceTopic) => void;
  private readonly onChange?: (workspaceId: string) => void;
  constructor(
    config: pg.PoolConfig,
    privateAvailable: () => boolean,
    onFailure: (error: Error) => void,
    onChange?: (workspaceId: string) => void,
    onCommit?: (workspaceId: string, topic: WorkspaceTopic) => void,
  ) {
    this.onChange = onChange;
    this.onCommit = onCommit;
    this.pool = new pg.Pool({ ...config, max: 8, idleTimeoutMillis: 30_000 });
    this.pool.on('error', onFailure);
    this.available = privateAvailable;
  }
  private available: () => boolean;
  get workspaceId() {
    const scope = this.scope.getStore();
    return scope?.active ? scope.workspaceId : undefined;
  }
  async run<T>(workspaceId: string | null, fn: () => Promise<T>): Promise<T> {
    const current = this.scope.getStore();
    if (current?.active) {
      if (workspaceId !== null && current.workspaceId !== workspaceId)
        throw new Error('Cross-workspace transaction is forbidden');
      return fn();
    }
    const previous = this.tails.get(workspaceId);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(workspaceId, tail);
    await previous;
    let client: pg.PoolClient | undefined,
      scope: Scope | undefined,
      discard = false;
    try {
      if (!this.available())
        throw new Error('Tenant database unavailable; uncertain operations are not replayed');
      client = await this.pool.connect();
      if (!this.available()) throw new Error('Tenant database unavailable');
      scope = {
        active: true,
        workspaceId,
        client,
        wakeMaintenance: false,
        changes: new Set<WorkspaceTopic>(),
      };
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.workspace_id',$1,true)", [workspaceId || '']);
      const result = await this.scope.run(scope, fn);
      await client.query('COMMIT');
      scope.active = false;
      if (workspaceId) for (const topic of scope.changes) this.onCommit?.(workspaceId, topic);
      return result;
    } catch (error) {
      if (client)
        await client.query('ROLLBACK').catch(() => {
          discard = true;
        });
      throw error;
    } finally {
      if (scope) scope.active = false;
      client?.release(discard);
      release();
      if (this.tails.get(workspaceId) === tail) this.tails.delete(workspaceId);
      // Also wake on an uncertain commit or rollback. An extra read is safe.
      if (workspaceId && scope?.wakeMaintenance) this.onChange?.(workspaceId);
    }
  }
  async query<Row extends pg.QueryResultRow>(sql: string, values: unknown[] = []) {
    const scope = this.scope.getStore();
    if (!scope?.active) throw new Error('Tenant query requires a transaction');
    const result = await scope.client.query<Row>(sql, values);
    if (result.command !== 'SELECT' && result.rowCount !== 0) {
      const table = noteChange(scope.changes, sql);
      // The conversation service signals its participants after commit. These
      // tables cannot enqueue work. Mixed and unrecognized writes still wake
      // maintenance, including when the commit outcome is uncertain.
      if (table !== 'multiplayer_conversations' && table !== 'multiplayer_conversation_messages')
        scope.wakeMaintenance = true;
    }
    return result;
  }
  async close() {
    await Promise.all(this.tails.values());
    await this.pool.end();
  }
}
