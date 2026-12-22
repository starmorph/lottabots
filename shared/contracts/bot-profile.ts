import { BOT_INSTRUCTIONS_MAX_LENGTH } from './bot-instructions.ts';
import { normalizeModelSelection, type ModelSelection } from './model-settings.ts';
import { isRecord } from './validation.ts';
import type { AvatarRecipe } from './avatar.ts';
import type { CoreToolId } from './tool-capability.ts';
export type BotProfile = {
  modelSelection?: ModelSelection | null;
  name: string;
  instructions: string;
  debugEnabled?: boolean;
  avatar?: AvatarRecipe;
  enabledTools?: CoreToolId[];
};
import { normalizeAvatar } from './avatar.ts';
import { normalizeEnabledTools } from './tool-capability.ts';
export { normalizeEnabledTools } from './tool-capability.ts';
/** Role-free profile fields; explicit tool selections use the fixed core catalog. */
export function normalizeBotProfile(input: unknown): BotProfile {
  if (!isRecord(input)) {
    throw new Error('Bot profile required');
  }
  const name = field(input.name, 'Name', 40, true);
  const instructions = field(input.instructions ?? '', 'Instructions', BOT_INSTRUCTIONS_MAX_LENGTH);
  if (input.debugEnabled !== undefined && typeof input.debugEnabled !== 'boolean')
    throw new Error('Debug mode must be a boolean');
  return {
    name,
    ...(input.modelSelection === undefined
      ? {}
      : {
          modelSelection:
            input.modelSelection === null ? null : normalizeModelSelection(input.modelSelection),
        }),
    instructions,
    ...(input.debugEnabled === undefined ? {} : { debugEnabled: input.debugEnabled }),
    ...(input.avatar === undefined ? {} : { avatar: normalizeAvatar(input.avatar) }),
    ...(input.enabledTools === undefined
      ? {}
      : { enabledTools: normalizeEnabledTools(input.enabledTools) }),
  };
}

function field(value: unknown, label: string, max: number, required = false) {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.length > max ||
    (required && !value.trim())
  ) {
    throw new Error(`${label} must contain ${required ? '1' : '0'}–${max} characters`);
  }
  return value.trim();
}
