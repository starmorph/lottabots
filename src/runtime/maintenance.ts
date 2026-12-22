import { drainEventQueue } from '../triggers/queue.ts';
import type { Session } from '../session.ts';
import type { Lab } from '../lab.ts';
import { reconcileTaskLiveness } from './task-watchdog.ts';
type Context = Pick<
  Lab,
  | 'closing'
  | 'reconcileSkillResults'
  | 'reconcileRecoveryPayloads'
  | 'store'
  | 'config'
  | 'deps'
  | 'sessions'
  | 'stop'
  | 'pause'
  | 'atomic'
  | 'flushEvents'
  | 'routines'
  | 'pump'
>;
export function sessionNeedsMaintenance(
  s: Pick<Session, 'stopped' | 'expiresAt' | 'agentBusy' | 'mode'>,
) {
  return !s.stopped && (Date.now() > s.expiresAt || (s.agentBusy && s.mode !== 'agent'));
}
export async function tick(this: Context): Promise<void> {
  if (this.closing) return;
  await this.reconcileSkillResults();
  await this.reconcileRecoveryPayloads();
  await reconcileTaskLiveness.call(this);
  for (const s of this.sessions.values()) {
    if (!sessionNeedsMaintenance(s)) continue;
    if (Date.now() > s.expiresAt) await this.stop(s, !!s.activeTaskId);
    if (!s.stopped && s.agentBusy && s.mode !== 'agent')
      await this.pause(
        s.botId,
        'An action outcome is uncertain. Inspect the desktop before resuming.',
      );
  }
  await this.atomic(() => this.flushEvents());
  if (!this.closing)
    await drainEventQueue(this, (work) =>
      this.atomic(() => (this.closing ? Promise.resolve() : work())),
    );
  if (!this.closing) await this.routines.tick();
  if (this.closing || this.config.executionEnabled === false) return;
  // Events and routines above may have just queued work. Keep bot order for
  // the workspace capacity limit. The pump rechecks every execution fence.
  const ready = await this.store.query<{ id: string }>(
    `SELECT b.id FROM bots b
     WHERE b.json->>'deletedAt' IS NULL AND b.json->>'deletingAt' IS NULL
       AND b.json->>'paused' IS DISTINCT FROM 'true'
       AND EXISTS (SELECT 1 FROM tasks t WHERE t.bot_id=b.id AND t.json->>'status'='queued')
     ORDER BY b.seq`,
  );
  await Promise.all(ready.map((bot) => this.pump(bot.id)));
}
