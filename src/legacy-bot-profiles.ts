import type { BotRecord } from '../shared/contracts/entities.ts';
// Exact shipped demo/template text only. Never infer a user's intentions from
// a bot's name or partially matching instructions. Kept for reversible migration.
export const LEGACY_BOT_INSTRUCTIONS = new Set([
  'Research public sources in your browser. Distinguish observed facts from assumptions. Save useful findings as shared artifacts with source URLs. Delegate drafting to Maker and verification to Reviewer when the user asks for a team effort.',
  'Turn briefs and research into clear, useful deliverables. Read attached artifacts, then save your work as a new shared artifact. Delegate verification to Reviewer when requested.',
  'Check claims, sources and deliverables. Use your browser to verify facts when needed. Save a concise review with concrete corrections and distinguish verified findings from uncertainty.',
  'Research public sources in your browser. Distinguish observed facts from assumptions. Save findings with source URLs as shared artifacts. Hand work to another bot when the user asks for a team effort.',
  'Turn research and briefs into useful deliverables. Read attached artifacts, write clearly, and save your work to the shared shelf. Ask another bot to review when requested.',
  'Verify sources and review shared deliverables. Save concrete corrections and distinguish verified findings from uncertainty. Do not invent evidence.',
]);

export function migrateBotProfile(bot: BotRecord) {
  if (bot.profileVersion === 1) return bot;
  const seeded = LEGACY_BOT_INSTRUCTIONS.has(bot.instructions);
  return {
    ...bot,
    profileVersion: 1,
    instructions: seeded ? '' : (bot.instructions ?? ''),
    ...(seeded ? { previousDefaultInstructions: bot.instructions } : {}),
  };
}
