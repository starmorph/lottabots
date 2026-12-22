import type { FlowContext } from '@renderinc/sdk/workflows';
// Versioned deterministic orchestration. I/O, UUIDs, model calls and clocks all
// belong inside executeTurn. Private checkpoint payloads remain in Postgres.
export async function runDurableBotFlow(
  ctx: FlowContext,
  { taskId, attemptId, scope = null }: { taskId: string; attemptId: string; scope?: unknown },
  executeTurn: (
    taskId: string,
    attemptId: string,
    scope: unknown,
    turn: number,
  ) => Promise<{ done: boolean; blocked?: boolean }>,
) {
  for (let turn = 0; turn < 40; turn++) {
    const result = await ctx.step('bot-turn-v1', executeTurn, [taskId, attemptId, scope, turn], {
      retry: { maxRetries: 1, waitDurationMs: 1000 },
    });
    if (result.done) return { done: true, blocked: result.blocked === true };
  }
  throw new Error('Bot turn limit reached');
}
export function durableDispatchEnabled(env = process.env) {
  return env.DURABLE_EXECUTION_ENABLED === 'true' && env.RENDER_USE_LOCAL_DEV !== 'true';
}
