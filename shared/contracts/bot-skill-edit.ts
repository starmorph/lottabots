import { isRecord, type JsonObject } from './validation.ts';

export const SKILL_NAMES_SCHEMA: JsonObject = {
  type: 'array',
  maxItems: 60,
  items: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$' },
};
export const SAVE_SKILLS_SCHEMA: JsonObject = {
  type: 'array',
  maxItems: 20,
  description:
    'Create or edit custom SKILL.md files. Include YAML frontmatter with matching name and a description. Existing reference files are preserved. Bundled Render skills cannot be edited.',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'content'],
    properties: {
      name: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$' },
      content: { type: 'string', minLength: 1, maxLength: 60000 },
      expectedSha256: {
        type: 'string',
        pattern: '^[a-f0-9]{64}$',
        description:
          'Required when editing an existing skill. Copy its current sha256 from read_skill; omit for a new skill.',
      },
    },
  },
};
export function normalizeSkillNames(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 60 ||
    !value.every(
      (name: unknown): name is string =>
        typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(name),
    )
  )
    throw new Error('Select up to 60 valid skill names');
  return [...new Set(value)].sort();
}
export function normalizeSavedSkills(
  value: unknown,
): { name: string; content: string; expectedSha256?: string }[] {
  if (!Array.isArray(value) || value.length > 20) throw new Error('Save up to 20 custom skills');
  const names = new Set<string>();
  let total = 0;
  return value.map((item: unknown) => {
    if (
      !isRecord(item) ||
      Object.keys(item).some((key) => !['name', 'content', 'expectedSha256'].includes(key))
    )
      throw new Error('Invalid skill fields');
    const [name] = normalizeSkillNames([item.name]);
    if (names.has(name)) throw new Error('Duplicate skill name');
    names.add(name);
    if (
      typeof item.content !== 'string' ||
      !item.content.trim() ||
      item.content.includes('\0') ||
      item.content.length > 60000 ||
      (total += item.content.length) > 200000
    )
      throw new Error('Skill content exceeds limits or is invalid');
    if (
      item.expectedSha256 !== undefined &&
      (typeof item.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.expectedSha256))
    )
      throw new Error('Invalid skill version');
    return {
      name,
      content: item.content,
      ...(item.expectedSha256 === undefined ? {} : { expectedSha256: item.expectedSha256 }),
    };
  });
}
