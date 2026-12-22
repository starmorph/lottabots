import type { Store } from '../store.ts';

export type SkillWriteContext = {
  store: Store;
  desktop: (botId: string) => { skillBusy?: unknown } | undefined;
};

/** Skill files are restored into the sandbox before commands, so never replace
 * them while a skill install or command for this bot may still be running. */
export async function assertSkillsIdle(context: SkillWriteContext, botId: string) {
  const active = await context.store.query(
    "SELECT task_id FROM skill_operations WHERE task_id IN (SELECT id FROM tasks WHERE bot_id=$1 AND json->>'status' IN ('queued','dispatching','running')) AND json->>'status' IN ('reserved','running') LIMIT 1",
    [botId],
  );
  if (context.desktop(botId)?.skillBusy || active.length)
    throw new Error('Wait for the target bot’s active command');
}
