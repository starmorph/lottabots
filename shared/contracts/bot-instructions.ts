export const BOT_INSTRUCTIONS_MAX_LENGTH = 24_000;
export const BOT_INSTRUCTIONS_WARNING_LENGTH = 6_000;

export function botInstructionsWarning(instructions: string): string | undefined {
  if (instructions.length <= BOT_INSTRUCTIONS_WARNING_LENGTH) return undefined;
  return `Long instructions: ${instructions.length.toLocaleString('en-US')} / ${BOT_INSTRUCTIONS_MAX_LENGTH.toLocaleString('en-US')} characters. Keep them focused so the bot can follow them reliably.`;
}
