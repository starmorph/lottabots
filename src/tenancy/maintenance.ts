import type { Authorization } from '../../shared/contracts/entities.ts';
import type { TenancyStore } from './store.ts';
import type { WorkspaceApp } from '../runtime-types.ts';
import type { SlackService } from '../slack/service.ts';
import type { MultiplayerService } from '../multiplayer/service.ts';

type App = WorkspaceApp & { scope: Authorization };
type Work = (targets: Authorization[]) => Promise<string[]>;

/** One coordinator, one set of changed IDs. Only the initial pass and explicit
 * membership changes need an inventory. A bounded rotating audit covers lost
 * signals without scheduling an interval or a query for every idle tenant. */
export function tenantMaintenance(
  tenancy: TenancyStore,
  apps: Map<string, App>,
  slack: Pick<SlackService, 'tick' | 'invalidate'>,
  collaboration: Pick<MultiplayerService, 'sweep'>,
  revoke: (app: App) => Promise<void>,
  ready: () => boolean,
) {
  let full = true,
    closed = false;
  const deadlines = new Map<string, NodeJS.Timeout>();
  const changed = new Set<string>(),
    watch = new Set<string>();
  const slackDue = new Set<string>(),
    threadsDue = new Set<string>();
  const unsubscribe = tenancy.observeActivity((id) => {
    if (id === null) full = true;
    else {
      changed.add(id);
      slack.invalidate(id);
      // A committed write may have enqueued a webhook or completed a bot
      // reply. Do not make delivery wait for the next membership pass.
      if (!full) {
        slackDue.add(id);
        threadsDue.add(id);
      }
    }
  });
  let audit = apps.keys(),
    nextAudit = 0,
    lastSweep = -Infinity;
  async function discover() {
    if (!ready()) return;
    const all = full;
    full = false;
    const now = performance.now();
    if (now >= nextAudit) {
      nextAudit = now + 5000;
      const id = audit.next().value ?? (audit = apps.keys()).next().value;
      if (id) {
        changed.add(id);
        tenancy.wake(id);
        slackDue.add(id);
        threadsDue.add(id);
      }
    }
    const dirty = new Set(changed);
    changed.clear();
    const ids = all ? undefined : [...new Set([...dirty, ...watch])];
    if (ids?.length === 0) return;
    try {
      const owners = await tenancy.listActiveWorkspaces(ids).catch(() => {
        // Fall back to the locked per-app check if the inventory failed.
        if (all) full = true;
        for (const id of dirty) changed.add(id);
        return [];
      });
      const active = new Map(owners.map((scope) => [scope.workspaceId, scope]));
      for (const id of ids ?? apps.keys()) {
        if (!ready()) return;
        const app = apps.get(id);
        const owner = active.get(id);
        if (
          app &&
          (!owner ||
            owner.userId !== app.scope.userId ||
            owner.authorizationVersion !== app.scope.authorizationVersion)
        ) {
          // Confirm revocation under the same lock used at admission.
          try {
            await tenancy.assertMembership(app.scope);
          } catch {
            if (apps.get(id) === app) await revoke(app);
          }
        }
        const current = apps.get(id);
        if (current && [...current.lab.sessions.values()].some((session) => !session.stopped))
          watch.add(id);
        else watch.delete(id);
      }
      for (const scope of owners) {
        if (all) {
          slack.invalidate(scope.workspaceId);
          slackDue.add(scope.workspaceId);
        }
        if (all || watch.has(scope.workspaceId)) threadsDue.add(scope.workspaceId);
      }
    } catch (error) {
      if (all) full = true;
      for (const id of dirty) changed.add(id);
      throw error;
    }
  }

  // Remove only the work we are about to inspect. A concurrent commit stays
  // pending. Errors recheck durable state; no external action is replayed here.
  async function drain(due: Set<string>, work: Work) {
    if (!ready() || !due.size) return;
    const ids = [...due];
    due.clear();
    try {
      const targets = await tenancy.listActiveWorkspaces(ids);
      if (ready()) for (const id of await work(targets)) due.add(id);
    } catch (error) {
      for (const id of ids) due.add(id);
      throw error;
    }
  }
  function scheduleExpiry(id: string, at: number) {
    if (closed) return;
    clearTimeout(deadlines.get(id));
    const timer = setTimeout(
      () => {
        deadlines.delete(id);
        threadsDue.add(id);
      },
      Math.min(2_000_000_000, Math.max(1, at - Date.now())),
    );
    timer.unref();
    deadlines.set(id, timer);
  }
  return {
    close: () => {
      closed = true;
      unsubscribe();
      for (const timer of deadlines.values()) clearTimeout(timer);
      deadlines.clear();
    },
    discover,
    slack: () => drain(slackDue, (scopes) => slack.tick(scopes)),
    collaboration: () => {
      if (performance.now() - lastSweep < 5000 || !threadsDue.size) return;
      lastSweep = performance.now();
      return drain(threadsDue, (scopes) => collaboration.sweep(scopes, scheduleExpiry));
    },
  };
}
