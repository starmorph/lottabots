import { BOT_INSTRUCTIONS_MAX_LENGTH } from './bot-instructions.ts';
import {
  ACCESSORIES,
  ACCESSORY_NAMES,
  COLOR_NAMES,
  FACE_NAMES,
  SHAPE_NAMES,
  type AvatarRecipe,
} from './avatar.ts';
import { normalizeBotProfile } from './bot-profile.ts';
import { CORE_TOOL_IDS, normalizeEnabledTools } from './tool-capability.ts';
import {
  SKILL_NAMES_SCHEMA,
  SAVE_SKILLS_SCHEMA,
  normalizeSkillNames,
  normalizeSavedSkills,
} from './bot-skill-edit.ts';
import { isRecord, type JsonObject, type ToolDefinition } from './validation.ts';

export const APPEARANCE_SCHEMA: JsonObject = {
  type: 'object',
  additionalProperties: false,
  // OpenAI strict tool schemas reject minProperties. normalizeAppearance enforces
  // a nonempty patch at the runtime boundary instead.
  description:
    'Change only the requested avatar features. Other features stay as they are. Sky is blue, Sage green, Lilac purple, Butter yellow, Apricot orange, and Rose pink.',
  properties: {
    shape: { type: 'string', enum: [...SHAPE_NAMES] },
    color: { type: 'string', enum: [...COLOR_NAMES] },
    face: {
      type: 'string',
      enum: [...FACE_NAMES],
      description: 'The resting eye expression; activity animations still apply.',
    },
    accessory: { type: 'string', enum: [...ACCESSORY_NAMES] },
    shaded: { type: 'boolean', description: 'Enable soft shading; false gives a flat color.' },
  },
};

export const UPDATE_BOT_TOOL: ToolDefinition = {
  name: 'update_bot',
  description:
    'Update a bot at the user’s explicit request: name, appearance, instructions, built-in tools, or custom skills. Read get_bot first before changing behavior. Defaults to this bot. You can grant only tools enabled for your current task; additional capabilities require the user’s settings. New grants apply to new tasks; revoking tools interrupts affected tasks. Public skill installation uses install_skill in the target bot’s own chat. Does not manage credentials or connector grants.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      botId: {
        type: 'string',
        description:
          'Omit for this bot. Use an exact hub bot ID only when the user clearly identifies another bot.',
      },
      name: { type: 'string', minLength: 1, maxLength: 40 },
      appearance: APPEARANCE_SCHEMA,
      instructions: {
        type: 'string',
        maxLength: BOT_INSTRUCTIONS_MAX_LENGTH,
        description:
          'Replace instructions, preserving unrelated preferences read with get_bot. Empty string explicitly clears them.',
      },
      expectedInstructions: {
        type: 'string',
        maxLength: BOT_INSTRUCTIONS_MAX_LENGTH,
        description:
          'Required when changing instructions. Copy the current instructions returned by get_bot; stale changes are rejected.',
      },
      enableTools: {
        type: 'array',
        maxItems: 32,
        items: { type: 'string', enum: [...CORE_TOOL_IDS] },
        description:
          'Enable these built-in capabilities for future tasks, only when requested by the user.',
      },
      disableTools: {
        type: 'array',
        maxItems: 32,
        items: { type: 'string', enum: [...CORE_TOOL_IDS] },
        description: 'Revoke these capabilities now. Affected queued and active tasks will stop.',
      },
      saveSkills: SAVE_SKILLS_SCHEMA,
      copySkills: {
        ...SKILL_NAMES_SCHEMA,
        description:
          'Copy selected skills from this bot to the target bot, preserving provenance. Existing custom skills of the same name are replaced.',
      },
      removeSkills: {
        ...SKILL_NAMES_SCHEMA,
        description:
          'Remove selected custom skills from the target bot. Bundled Render skills cannot be removed.',
      },
    },
  },
};

export const GET_BOT_TOOL: ToolDefinition = {
  name: 'get_bot',
  description:
    'Read a bot’s saved instructions, appearance, enabled tools, available tool catalog and installed skill metadata before editing its setup. Defaults to this bot; use an exact teammate ID for another bot. No credentials or private chat history are returned.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: { botId: { type: 'string' } },
  },
};

export function normalizeBotTarget(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[a-z0-9-]{1,100}$/.test(value))
    throw new Error('Invalid bot ID');
  return value;
}

export function normalizeAppearance(value: unknown): Partial<AvatarRecipe> {
  if (
    !isRecord(value) ||
    !Object.keys(value).length ||
    Object.keys(value).some(
      (key) => !['shape', 'color', 'face', 'accessory', 'shaded'].includes(key),
    )
  )
    throw new Error('Provide only supported appearance settings');
  const patch: Partial<AvatarRecipe> = {};
  for (const [key, names] of [
    ['shape', SHAPE_NAMES],
    ['color', COLOR_NAMES],
    ['face', FACE_NAMES],
  ] as const) {
    if (value[key] === undefined) continue;
    const index = names.findIndex((name) => name === value[key]);
    if (index < 0) throw new Error(`Unsupported avatar ${key}`);
    patch[key] = index;
  }
  if (value.accessory !== undefined) {
    const accessory = ACCESSORIES.find(({ name }) => name === value.accessory);
    if (!accessory) throw new Error('Unsupported avatar accessory');
    patch.accessory = accessory.id;
  }
  if (value.shaded !== undefined) {
    if (typeof value.shaded !== 'boolean') throw new Error('Invalid avatar shading');
    patch.shaded = value.shaded;
  }
  if (!Object.keys(patch).length) throw new Error('Provide an appearance change');
  return patch;
}

export function normalizeBotCustomization(value: unknown) {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          'botId',
          'name',
          'appearance',
          'instructions',
          'expectedInstructions',
          'enableTools',
          'disableTools',
          'saveSkills',
          'copySkills',
          'removeSkills',
        ].includes(key),
    )
  )
    throw new Error('Invalid bot customization fields');
  if (!Object.keys(value).some((key) => key !== 'botId' && value[key] !== undefined))
    throw new Error('Provide a bot setting to change');
  if (
    value.botId !== undefined &&
    (typeof value.botId !== 'string' || !/^[a-z0-9-]{1,100}$/.test(value.botId))
  )
    throw new Error('Invalid bot ID');
  if (value.instructions !== undefined && typeof value.instructions !== 'string')
    throw new Error('Instructions must be a string');
  if (
    value.instructions !== undefined &&
    (typeof value.expectedInstructions !== 'string' ||
      value.expectedInstructions.length > BOT_INSTRUCTIONS_MAX_LENGTH)
  )
    throw new Error('Read get_bot and supply expectedInstructions before changing instructions');
  if (value.expectedInstructions !== undefined && value.instructions === undefined)
    throw new Error('expectedInstructions requires an instructions change');
  const enableTools =
    value.enableTools === undefined ? [] : normalizeEnabledTools(value.enableTools);
  const disableTools =
    value.disableTools === undefined ? [] : normalizeEnabledTools(value.disableTools);
  if (enableTools.some((id) => disableTools.includes(id)))
    throw new Error('Cannot enable and disable the same tool');
  const saveSkills = value.saveSkills === undefined ? [] : normalizeSavedSkills(value.saveSkills);
  const copySkills = value.copySkills === undefined ? [] : normalizeSkillNames(value.copySkills);
  const removeSkills =
    value.removeSkills === undefined ? [] : normalizeSkillNames(value.removeSkills);
  const allNames = [...saveSkills.map((skill) => skill.name), ...copySkills, ...removeSkills];
  if (new Set(allNames).size !== allNames.length) throw new Error('Use one operation per skill');
  return {
    enableTools,
    disableTools,
    saveSkills,
    copySkills,
    removeSkills,
    ...(value.instructions === undefined
      ? {}
      : {
          expectedInstructions:
            typeof value.expectedInstructions === 'string' ? value.expectedInstructions : undefined,
          instructions: normalizeBotProfile({ name: 'Bot', instructions: value.instructions })
            .instructions,
        }),
    ...(value.botId === undefined ? {} : { botId: value.botId }),
    ...(value.name === undefined ? {} : { name: normalizeBotProfile({ name: value.name }).name }),
    ...(value.appearance === undefined ? {} : { avatar: normalizeAppearance(value.appearance) }),
  };
}

export function describeAppearance(avatar: AvatarRecipe) {
  return {
    shape: SHAPE_NAMES[avatar.shape],
    color: COLOR_NAMES[avatar.color],
    face: FACE_NAMES[avatar.face],
    accessory: ACCESSORIES.find(({ id }) => id === avatar.accessory)?.name ?? 'None',
    shaded: avatar.shaded,
  };
}
