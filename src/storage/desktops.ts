import type { DesktopRecord } from '../../shared/contracts/entities.ts';
import type { Session } from '../session.ts';
import type { Store } from '../store.ts';
type Context = Pick<
  Store,
  'query' | 'transaction' | 'tasks' | 'finishTask' | 'saveTask' | 'saveBot' | 'bot'
>;
export async function saveDesktop(this: Context, s: Session): Promise<void> {
  const record = {
    id: s.id,
    botId: s.botId,
    token: s.token,
    status: s.status,
    stopped: s.stopped,
    sandboxId: s.sandboxId,
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    desktopRunId: s.desktopRunId,
    projectDriveId: s.projectDriveId,
    workspaceClaimed: s.workspaceClaimed,
    cleanupConfirmed: s.cleanupConfirmed,
    computerRequested: s.computerRequested ?? true,
    workspaceReady: !!s.workspaceReady,
    createdForTaskId: s.createdForTaskId,
    startAuthorization: s.startAuthorization,
    ...(s.restoreSourceSandboxId ? { restoreSourceSandboxId: s.restoreSourceSandboxId } : {}),
  };
  await this.query(
    "INSERT INTO desktops(id,bot_id,json) SELECT $1,$2,$3 WHERE EXISTS (SELECT 1 FROM bots WHERE id=$2 AND json->>'deletedAt' IS NULL) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
    [s.id, s.botId, record],
  );
}
export async function desktops(this: Context): Promise<DesktopRecord[]> {
  return (
    await this.query<{ json: import('../../shared/contracts/entities.ts').DesktopRecord }>(
      'SELECT json FROM desktops ORDER BY seq',
    )
  ).map((r) => r.json);
}
export async function recover(this: Context): Promise<void> {
  return this.transaction(async () => {
    const affected = new Set<string>();
    for (const task of await this.tasks()) {
      if (['running', 'dispatching'].includes(task.status)) {
        affected.add(task.botId);
        await this.finishTask(
          task.id,
          'interrupted',
          'The app restarted during this task. Browser actions were not replayed. Inspect the desktop, then send a new task to continue.',
        );
      }
      if (task.status === 'queued') {
        affected.add(task.botId);
        if (!task.toolPolicy)
          await this.saveTask({
            ...task,
            status: 'cancelled',
            finishedAt: Date.now(),
            cancelReason: 'Task predates explicit tool permissions. Send a new message.',
          });
      }
    }
    for (const id of affected) await this.saveBot({ ...(await this.bot(id)), paused: true });
  });
}
