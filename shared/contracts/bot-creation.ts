import { BOT_INSTRUCTIONS_MAX_LENGTH } from './bot-instructions.ts';
import { normalizeBotProfile } from './bot-profile.ts';
import { APPEARANCE_SCHEMA, normalizeAppearance } from './bot-customization.ts';
import { CORE_TOOL_IDS } from './tool-capability.ts';
import { isRecord, type ToolDefinition } from './validation.ts';

export const CREATE_BOT_TOOL: ToolDefinition = {
  name: 'create_bot',
  description:
    'Create a new bot in this Bot Hub from a user request, after gathering its purpose and preferences in chat. Saves its profile without starting a sandbox or task. Select only optional tools enabled for your current task; omitted tools default to none. Optionally copy selected skills already installed for you. All bots include the bundled Render skills. Never copy secrets or private context unless explicitly requested.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 40 },
      appearance: APPEARANCE_SCHEMA,
      instructions: {
        type: 'string',
        maxLength: BOT_INSTRUCTIONS_MAX_LENGTH,
        description: 'The purpose, behavior and preferences worked out with the user.',
      },
      enabledTools: {
        type: 'array',
        items: { type: 'string', enum: [...CORE_TOOL_IDS] },
        maxItems: 32,
        description: 'Explicit optional tool selection, limited to your current task permissions.',
      },
      copySkills: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: 100 },
        maxItems: 60,
        description: 'Exact skill names from list_skills to copy to the new bot.',
      },
    },
  },
};

export function normalizeBotCreation(value: unknown) {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !['name', 'instructions', 'enabledTools', 'copySkills', 'appearance'].includes(key),
    )
  )
    throw new Error('Invalid bot creation fields');
  const profile = normalizeBotProfile(value);
  const skills = value.copySkills === undefined ? [] : value.copySkills;
  if (
    !Array.isArray(skills) ||
    skills.length > 60 ||
    !skills.every(
      (name: unknown): name is string =>
        typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(name),
    )
  )
    throw new Error('Select up to 60 installed skill names');
  return {
    name: profile.name,
    instructions: profile.instructions,
    ...(value.appearance === undefined
      ? {}
      : {
          appearance: normalizeAppearance(value.appearance),
        }),
    enabledTools: profile.enabledTools ?? [],
    copySkills: [...new Set(skills)].sort(),
  };
}
