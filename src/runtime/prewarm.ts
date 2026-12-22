import type { Lab } from '../lab.ts';
import type { Session } from '../session.ts';

type Context = Pick<
  Lab,
  'atomic' | 'config' | 'deps' | 'store' | 'desktop' | 'start' | 'closing' | 'assertExecution'
>;
type PrewarmResult = {
  status: 'disabled' | 'unavailable' | 'starting' | 'ready';
  workspaceId?: string;
};
function observation(session: Session): PrewarmResult {
  if (
    session.stopped ||
    Date.now() >= session.expiresAt ||
    ['dispatch-unknown', 'cleanup-needed', 'interrupted'].includes(session.status)
  )
    return { status: 'unavailable' };
  return {
    status: session.workspaceReady ? 'ready' : 'starting',
    workspaceId: session.id,
  };
}

/** Opening a bot may prepare compute, but never queues work or takes desktop control. */
export async function prewarmBot(
  this: Context,
  botId: string,
  reason: 'automatic' | 'drive' = 'automatic',
): Promise<PrewarmResult> {
  const existing = await this.atomic(async (): Promise<PrewarmResult | undefined> => {
    await this.deps.assertMembership?.();
    await this.store.bot(botId);
    if (
      (reason === 'automatic' && this.config.agentPrewarmEnabled !== true) ||
      this.config.executionEnabled === false ||
      !this.config.agentConfigured
    )
      return { status: 'disabled' };
    this.assertExecution();
    if (this.closing) throw new Error('App is stopping');
    const previous = this.desktop(botId);
    if (!previous) return undefined;
    // A stopped workspace is replaceable only after confirmed cleanup. Merely
    // reopening a chat must never repeat an uncertain create or dispatch.
    if (previous.status === 'stopped' && previous.cleanupConfirmed) return undefined;
    return observation(previous);
  });
  if (existing) return existing;
  // start() shares its per-bot in-flight promise with task workspace startup.
  // The lifecycle stays bounded by SESSION_SECONDS; reopening never renews it.
  const session = await this.start(botId, undefined, false);
  await this.deps.assertMembership?.();
  return observation(session);
}
