import type { TaskRecord } from '../../shared/contracts/entities.ts';
import type { Lab } from '../lab.ts';
import type { RuntimeDeps } from '../runtime-types.ts';
import { taskDeadlineExpired } from '../recovery/service.ts';

type Context = Pick<Lab, 'config' | 'store' | 'deps' | 'atomic' | 'sessions' | 'closing'>;
type WorkflowState = Awaited<ReturnType<NonNullable<RuntimeDeps['workflowStatus']>>>;
type Poll = { checkedAt: number; pending: boolean };
const polls = new WeakMap<Lab['store'], Map<string, Poll>>();
const live = (task: TaskRecord) => task.status === 'dispatching' || task.status === 'running';
const allowed = (context: Context, task: TaskRecord) =>
  !task.deletedAt &&
  !task.restoreQuarantined &&
  task.recovery?.status !== 'quarantined' &&
  (['userId', 'workspaceId', 'authorizationVersion'] as const).every(
    (key) => task.authorization?.[key] === context.config.tenantScope?.[key],
  );

async function interrupt(this: Context, observed: TaskRecord, deadline: boolean) {
  await this.atomic(async () => {
    if (this.closing) return;
    await this.deps.assertMembership?.();
    const task = await this.store.task(observed.id);
    if (
      !live(task) ||
      !allowed(this, task) ||
      task.attemptId !== observed.attemptId ||
      task.executionId !== observed.executionId ||
      task.workflowId !== observed.workflowId ||
      (deadline && !taskDeadlineExpired(task))
    )
      return;
    const message =
      (deadline
        ? 'The task reached its execution time limit.'
        : 'The worker stopped before finishing this task.') +
      (task.recovery?.pending
        ? ' An operation is still unconfirmed. Inspect its effects before starting new work.'
        : ' Saved results were kept.') +
      ' No work was retried.';
    await this.store.finishTask(task.id, 'interrupted', message);
    await this.store.saveBot({ ...(await this.store.bot(task.botId)), paused: true });
    await this.deps.assertMembership?.();
    const session = task.sessionId ? this.sessions.get(task.sessionId) : undefined;
    if (
      session &&
      !session.stopped &&
      session.activeTaskId === task.id &&
      session.epoch === task.desktopEpoch
    ) {
      session.agentBusy = false;
      session.activeTaskId = null;
      session.control('human');
      // Pending effects and skillBusy remain fenced until their actual outcomes are known.
      await this.store.saveDesktop(session);
    }
  });
}

async function poll(read: NonNullable<RuntimeDeps['workflowStatus']>, id: string, state: Poll) {
  state.checkedAt = Date.now();
  state.pending = true;
  const request = Promise.resolve()
    .then(() => read(id))
    .catch(() => null)
    .finally(() => {
      state.pending = false;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<WorkflowState | null>((resolve) => {
        timer = setTimeout(() => resolve(null), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Recovery receipts prove outcomes, not worker liveness. Only terminal provider status or
 * the existing execution deadline can stop an orphaned task; neither permits replay. */
export async function reconcileTaskLiveness(this: Context) {
  if (this.closing) return;
  await this.deps.assertMembership?.();
  const tasks = (
    await this.store.query<{ json: TaskRecord }>(
      "SELECT json FROM tasks WHERE json->>'status' IN ('dispatching','running')",
    )
  )
    .map((row) => row.json)
    .filter((task) => allowed(this, task));
  for (const task of tasks) if (taskDeadlineExpired(task)) await interrupt.call(this, task, true);
  const read = this.deps.workflowStatus;
  if (!read) return;
  let state = polls.get(this.store);
  if (!state) {
    state = new Map();
    polls.set(this.store, state);
  }
  const active = new Set(tasks.flatMap((task) => (task.workflowId ? [task.workflowId] : [])));
  for (const [id, entry] of state) if (!active.has(id) && !entry.pending) state.delete(id);
  const capacity = Math.max(0, 8 - [...state.values()].filter((entry) => entry.pending).length);
  const candidates = tasks
    .filter((task) => {
      const previous = task.workflowId ? state.get(task.workflowId) : undefined;
      return (
        task.workflowId &&
        !taskDeadlineExpired(task) &&
        !previous?.pending &&
        (!previous || Date.now() - previous.checkedAt >= 15000)
      );
    })
    .sort(
      (a, b) =>
        (state.get(a.workflowId!)?.checkedAt ?? 0) - (state.get(b.workflowId!)?.checkedAt ?? 0),
    )
    .slice(0, capacity);
  await Promise.all(
    candidates.map(async (task) => {
      const id = task.workflowId!;
      const entry = { checkedAt: Date.now(), pending: true };
      state.set(id, entry);
      const status = await poll(read, id, entry);
      if (status?.id === id && ['failed', 'canceled', 'succeeded'].includes(status.status))
        await interrupt.call(this, task, false);
    }),
  );
}
