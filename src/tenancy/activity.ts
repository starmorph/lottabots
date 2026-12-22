import { createHash } from 'node:crypto';
import type { Store } from '../store.ts';

// LISTEN channels span the database, including unrelated schemas.
export function membershipChannel(schema: string) {
  return 'render_bots_membership_' + createHash('sha256').update(schema).digest('hex').slice(0, 24);
}

// Signals only request a fresh, scoped read. The durable work already lives in
// the task, reminder, routine and receipt tables. Never dispatch from a signal.
const listeners = new WeakMap<Store, () => void>();
export function observeWorkspace(store: Store, wake: () => void) {
  listeners.set(store, wake);
  return () => {
    if (listeners.get(store) === wake) listeners.delete(store);
  };
}
export function wakeWorkspace(store: Store) {
  listeners.get(store)?.();
}
