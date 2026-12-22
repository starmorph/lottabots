import { createHash } from 'node:crypto';
import pg from 'pg';

// Workflow hosts normally use one restricted role. Bound both configuration
// retention and concurrent sockets when a process serves several configurations.
const databases = new Map<string, pg.Pool>();
const MAX_DATABASES = 8;
const MAX_WAITING = 32;

/** Reuse transport only. Every query still supplies its own immutable capability
 * and workspace; restricted functions use transaction-local tenant settings. */
export function resultWriterDatabase(config: pg.ClientConfig): pg.Pool | null {
  const key = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  let pool = databases.get(key);
  if (pool?.ending || pool?.ended) {
    databases.delete(key);
    pool = undefined;
  }
  if (pool) {
    if (pool.waitingCount >= MAX_WAITING) return null;
    databases.delete(key);
    databases.set(key, pool);
    return pool;
  }
  if (databases.size >= MAX_DATABASES) {
    const idle = [...databases].find(
      ([, candidate]) =>
        candidate.waitingCount === 0 && candidate.totalCount === candidate.idleCount,
    );
    if (!idle) return null;
    databases.delete(idle[0]);
    // Never end a pool with active or queued writes. Idle eviction is read-only.
    void idle[1].end().catch(() => {});
  }
  pool = new pg.Pool({
    ...config,
    application_name: 'render-bots-result-writer',
    max: 2,
    idleTimeoutMillis: 30_000,
    maxLifetimeSeconds: 120,
    allowExitOnIdle: true,
    connectionTimeoutMillis: 10_000,
    query_timeout: 30_000,
    statement_timeout: 25_000,
  });
  // pg removes failed idle sockets before emitting. Never log private database
  // diagnostics, connection configuration or a reservation capability here.
  pool.on('error', () => {});
  databases.set(key, pool);
  return pool;
}
