import type { Change, WorkspaceChanges } from '../storage/live-changes.ts';
import type { LiveChange } from '../../shared/contracts/live-changes.ts';

// A slow client gets the newest signal per key, never an unbounded queue.
// If too many distinct conversations change, request a full reconciliation.
export function streamChanges(source: WorkspaceChanges) {
  const pending = new Map<string, Change>();
  let wake: (() => void) | undefined;
  const close = source.subscribe((change) => {
    const key =
      typeof change === 'string'
        ? change
        : JSON.stringify([
            change.update.kind,
            change.update.id,
            change.update.kind === 'typing' ? change.update.userId : null,
          ]);
    if (pending.size >= 64) {
      pending.clear();
      pending.set('access', 'access');
      pending.set('progress', 'progress');
    }
    pending.set(key, change);
    wake?.();
  });
  async function wait(ms: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (pending.size) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wake = done;
      signal.addEventListener('abort', done, { once: true });
    });
    signal.throwIfAborted();
  }
  function drain() {
    const batch = [...pending.values()];
    pending.clear();
    return batch;
  }
  return { wait, drain, close };
}

export function visibleChanges(batch: readonly Change[], companyId?: string): LiveChange[] {
  const topics: LiveChange[] = [];
  for (const item of batch) {
    if (typeof item === 'string') topics.push(item);
    else if (companyId && item.companyId === companyId) topics.push(item.update);
  }
  return topics;
}
