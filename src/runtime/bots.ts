import { botVault } from '../vault/runtime.ts';
import { purgeBot } from '../bot-deletion.ts';
import type { Lab } from '../lab.ts';
import { Session } from '../session.ts';
type Context = Pick<
  Lab,
  | 'credentials'
  | 'closing'
  | 'atomic'
  | 'deps'
  | 'store'
  | 'desktop'
  | 'stop'
  | 'deleting'
  | 'deleteBotOnce'
  | 'routines'
  | 'reminders'
  | 'sessions'
  | 'starting'
  | 'drainTasks'
  | 'latest'
>;
type ProfileContext = Pick<Lab, 'atomic' | 'deps' | 'store' | 'desktop'>;
export async function prepareBotProfileUpdate(this: ProfileContext, botId: string, input: unknown) {
  let terminate: Session | undefined;
  const interruptedTaskIds: string[] = [];
  const bot = await this.atomic(async () => {
    await this.deps.assertMembership?.();
    const previous = await this.store.bot(botId),
      updated = await this.store.updateBotProfile(botId, input);
    const removed = previous.enabledTools.filter((id) => !updated.enabledTools.includes(id));
    if (removed.length) {
      for (const task of await this.store.tasks(botId)) {
        if (
          !['queued', 'dispatching', 'running'].includes(task.status) ||
          !task.toolPolicy?.enabledTools.some((id) => removed.includes(id))
        )
          continue;
        interruptedTaskIds.push(task.id);
        const message =
          'Tool access changed. This task was interrupted and will not be replayed. Send a new message to continue.';
        if (task.status === 'queued')
          await this.store.saveTask({
            ...task,
            status: 'cancelled',
            finishedAt: Date.now(),
            cancelReason: message,
          });
        else await this.store.finishTask(task.id, 'interrupted', message);
        const s = this.desktop(botId);
        if (s && s.activeTaskId === task.id) {
          s.control('human');
          s.activeTaskId = null;
          s.agentBusy = false;
          // An already delivered shell command cannot be revoked with a UI flag.
          // Terminate that sandbox; keep ordinary human desktop access available.
          if (s.skillBusy || (s.createdForTaskId === task.id && !s.workspaceReady)) {
            s.stop();
            terminate = s;
          }
          await this.store.saveDesktop(s);
        }
      }
    }
    await this.deps.assertMembership?.();
    return updated;
  });
  return { bot, terminate, interruptedTaskIds };
}
export async function updateBotProfile(this: Context, botId: string, input: unknown) {
  const { bot, terminate } = await prepareBotProfileUpdate.call(this, botId, input);
  if (terminate) await this.stop(terminate, false);
  return bot;
}
export async function deleteBot(
  this: Context,
  botId: string,
): Promise<{ ok: boolean } | undefined> {
  if (this.deleting.has(botId)) return this.deleting.get(botId);
  const work = this.deleteBotOnce(botId);
  this.deleting.set(botId, work);
  try {
    return await work;
  } finally {
    this.deleting.delete(botId);
  }
}
export async function deleteBotOnce(this: Context, botId: string): Promise<{ ok: boolean }> {
  await botVault(this).assertEmpty(botId);
  await this.credentials.sealForDeletion(botId);
  const pending = await this.atomic(async () => {
    await this.deps.assertMembership?.();
    const [record] = await this.store.query<{
      json: import('../../shared/contracts/entities.ts').BotRecord;
    }>('SELECT json FROM bots WHERE id=$1', [botId]);
    if (!record) throw new Error('Bot not found');
    if (record.json.deletedAt) return false;
    await this.credentials.assertDeletionSealed(botId);
    await botVault(this).assertEmpty(botId);
    const bot = await this.store.bot(botId, { includeDeleting: true }),
      now = Date.now();
    // Revoke execution before awaiting any network cleanup. A failed cleanup
    // leaves this durable, visible marker and cannot accept fresh work.
    for (const task of await this.store.tasks(botId))
      if (['queued', 'dispatching', 'running', 'waiting', 'unknown'].includes(task.status))
        await this.store.saveTask({
          ...task,
          status: 'cancelled',
          finishedAt: now,
          cancelReason: 'Bot deleted.',
        });
    for (const { json: routine } of await this.store.query<{
      json: import('../../shared/contracts/routine.ts').Routine;
    }>("SELECT json FROM routines WHERE bot_id=$1 AND json->>'deletedAt' IS NULL", [botId]))
      await this.routines.save({
        ...routine,
        enabled: false,
        deletedAt: now,
        updatedAt: now,
        nextRunAt: null,
        nextLocalTime: null,
        scheduleVersion: routine.scheduleVersion + 1,
      });
    for (const { json: reminder } of await this.store.query<{
      json: import('../../shared/contracts/reminder.ts').Reminder;
    }>("SELECT json FROM reminders WHERE bot_id=$1 AND status='pending'", [botId]))
      await this.reminders.save({
        ...reminder,
        status: 'cancelled',
        cancelledAt: now,
        updatedAt: now,
        version: reminder.version + 1,
      });
    await this.store.saveBot({
      ...bot,
      deletingAt: bot.deletingAt || now,
      paused: true,
      sidebar: { ...bot.sidebar, hidden: false },
    });
    for (const s of this.sessions.values())
      if (s.botId === botId) {
        s.agentBusy = false;
        s.activeTaskId = null;
        if (s.status !== 'stopped') s.stop();
        await this.store.saveDesktop(s);
      }
    return true;
  });
  if (!pending) return { ok: true };
  // Dispatch completions may still persist their IDs; let them settle before
  // removing records. No dispatch, create, or submission is replayed.
  await Promise.allSettled(
    [this.starting.get(botId), this.drainTasks(botId)].filter((work) => work !== undefined),
  );
  const sessions = [...this.sessions.values()].filter((s) => s.botId === botId);
  for (const s of sessions) {
    if (s.status !== 'stopped') await this.stop(s, false);
    if (
      s.status !== 'stopped' ||
      (!s.sandboxId && !s.cleanupConfirmed && s.workspaceClaimed !== false)
    )
      throw Object.assign(
        new Error(
          `Sandbox cleanup is not confirmed for ${s.sandboxId || `session ${s.id}`}. The bot is paused and its cleanup records are retained. Retry deletion after checking its sandbox.`,
        ),
        { code: 'bot_cleanup_pending' },
      );
  }
  await this.atomic(async () => {
    await this.deps.assertMembership?.();
    if (sessions.some((s) => s.status !== 'stopped'))
      throw Object.assign(
        new Error(
          'Sandbox cleanup changed while deleting. Its cleanup records are retained; retry after checking the sandbox.',
        ),
        { code: 'bot_cleanup_pending' },
      );
    await purgeBot(this.store, botId);
    for (const s of sessions) this.sessions.delete(s.id);
    this.latest.delete(botId);
  });
  return { ok: true };
}
