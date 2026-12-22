import { AsyncLocalStorage } from 'node:async_hooks';
import { observeWorkspace } from '../tenancy/activity.ts';
import { sessionNeedsMaintenance } from './maintenance.ts';
import type { Lab } from '../lab.ts';
import type { NotificationService } from '../notifications/service.ts';
import { startMaintenanceJobs } from './maintenance-jobs.ts';

type PendingWork = { reminders: boolean; notifications: boolean; scheduler: boolean };
type Schedule = (time: number) => void;
type Plan = {
  reminder: string | null;
  routine: string | null;
  notification: string | null;
  scheduler: boolean;
  watch: boolean;
};

// All dates come from the scoped durable records. On startup, every workspace
// gets one read to rebuild its timer. Local writes can only bring it forward.
export async function pendingWorkspaceWork(
  store: Lab['store'],
  schedule?: Schedule,
): Promise<PendingWork> {
  const [plan] = await store.query<Plan>(
    `SELECT
       (SELECT extract(epoch FROM min(due_at))*1000 FROM reminders WHERE status='pending') AS reminder,
       (SELECT min(json->>'nextRunAt') FROM routines WHERE json->>'deletedAt' IS NULL
          AND json->>'enabled'='true' AND json->>'trigger' IS DISTINCT FROM 'webhook') AS routine,
       least((SELECT min(CASE WHEN status='pending' THEN 0 WHEN status='sending' THEN updated_at+60001
                              ELSE created_at+604800001 END) FROM notification_outbox),
             (SELECT min(expires_at) FROM notification_presence),
             (SELECT min(expires_at) FROM notification_installations)) AS notification,
       (EXISTS (SELECT 1 FROM tasks WHERE json->>'status' IN ('dispatching','running'))
        OR EXISTS (SELECT 1 FROM tasks t JOIN bots b ON b.id=t.bot_id
                   WHERE t.json->>'status'='queued' AND b.json->>'paused' IS DISTINCT FROM 'true'
                   AND b.json->>'deletedAt' IS NULL AND b.json->>'deletingAt' IS NULL)
        OR EXISTS (SELECT 1 FROM bot_event_deliveries WHERE json->>'status'='pending')
        OR EXISTS (SELECT 1 FROM result_outbox WHERE digest IS NOT NULL AND delivered_at IS NULL)
        OR EXISTS (SELECT 1 FROM recovery_payloads WHERE payload IS NOT NULL AND applied_at IS NULL
                   AND payload_phase IN ('complete','checkpoint'))) AS scheduler,
       (EXISTS (SELECT 1 FROM result_outbox WHERE digest IS NULL AND delivered_at IS NULL)
        OR EXISTS (SELECT 1 FROM recovery_payloads WHERE payload IS NULL AND applied_at IS NULL
                   AND payload_phase IN ('complete','checkpoint'))) AS watch`,
  );
  const now = Date.now();
  const due = (time: number | null) => {
    if (time === null) return false;
    if (!Number.isFinite(time) || time <= now) return true;
    schedule?.(time);
    return false;
  };
  const reminders = due(plan.reminder === null ? null : Number(plan.reminder));
  const notifications = due(plan.notification === null ? null : Number(plan.notification));
  const scheduler = due(plan.routine === null ? null : Date.parse(plan.routine)) || plan.scheduler;
  // A restricted writer can complete a reservation outside this process.
  // Keep the watchdog and reconciliation cadence until it settles.
  if (plan.watch || scheduler || reminders || notifications) schedule?.(now + 1000);
  return { reminders, notifications, scheduler };
}

function workspaceClock(store: Lab['store'], ready: () => boolean) {
  let timer: NodeJS.Timeout | undefined;
  let deadline = Infinity;
  let run: (() => boolean) | undefined;
  // Never run maintenance inside the transaction that emitted a session event.
  const fire = AsyncLocalStorage.bind(() => {
    deadline = Infinity;
    if (!ready() || run?.()) schedule(Date.now() + 1000);
  });
  const schedule: Schedule = (time) => {
    if (!run || time >= deadline) return;
    clearTimeout(timer);
    deadline = time;
    // Coalesce bursts. Very distant deadlines are re-read before Node's
    // timeout limit, never allowed to wrap to a one-millisecond timer.
    timer = setTimeout(fire, Math.min(2_000_000_000, Math.max(250, time - Date.now())));
    timer.unref();
  };
  const subscribe = (start: () => boolean) => {
    run = start;
    const wake = () => schedule(Date.now() + 250);
    const unsubscribe = observeWorkspace(store, wake);
    wake();
    return () => {
      unsubscribe();
      run = undefined;
      clearTimeout(timer);
    };
  };
  return { schedule, subscribe };
}

export function startWorkspaceJobs(
  ready: () => boolean,
  lab: Lab,
  notifications: Pick<NotificationService, 'tick'>,
  sweep: () => Promise<unknown> | void,
) {
  const clock = workspaceClock(lab.store, ready);
  // Share one in-flight check across the three independent jobs.
  // If the hint is unavailable, run the independent jobs as usual.
  let reading: Promise<PendingWork> | undefined;
  const pending = () =>
    (reading ??= pendingWorkspaceWork(lab.store, clock.schedule)
      .catch(() => {
        clock.schedule(Date.now() + 1000);
        return { reminders: true, notifications: true, scheduler: true };
      })
      .finally(() => {
        reading = undefined;
      }));
  return startMaintenanceJobs(
    ready,
    {
      'Reminder scheduler': async () => {
        if ((await pending()).reminders && ready()) await lab.reminders.tick();
      },
      'Workspace scheduler': async () => {
        const { scheduler } = await pending();
        for (const session of lab.sessions.values()) {
          if (!session.stopped) clock.schedule(session.expiresAt + 1);
        }
        if (lab.pendingEvents.length || [...lab.sessions.values()].some(sessionNeedsMaintenance))
          clock.schedule(Date.now() + 1000);
        if (
          ready() &&
          (scheduler ||
            lab.pendingEvents.length ||
            [...lab.sessions.values()].some(sessionNeedsMaintenance))
        )
          await lab.tick();
      },
      'Notification delivery': async () => {
        if ((await pending()).notifications && ready()) await notifications.tick();
      },
      ...(lab.store.tenantScoped ? {} : { 'Session cleanup': sweep }),
    },
    lab.store.tenantScoped ? clock.subscribe : undefined,
  );
}
