import { SKILL_NAME_PATTERN, SKILL_UPLOAD_BYTES } from '../../shared/contracts/skill-upload.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import { workspaceOperation } from '../catalog/repository.ts';
import { fields } from '../catalog/validation.ts';
import { skillFrontmatter, validateSkillFiles } from './catalog.ts';
import { assertSkillsIdle, type SkillWriteContext } from './idle.ts';

function conflict(message: string) {
  return Object.assign(new Error(message), { code: 'skill_version_conflict' });
}

/** Installs a user-uploaded skill folder. The upload is the whole skill: replacing
 * an installed custom skill swaps every file and requires that skill's current sha256. */
export async function uploadSkill(
  context: SkillWriteContext,
  botId: string,
  value: unknown,
  requestId: string,
) {
  const input = fields(value, ['files', 'expectedSha256']);
  const expectedSha256 = input.expectedSha256 ?? null;
  if (
    expectedSha256 !== null &&
    (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256))
  )
    throw new Error('Invalid skill version');
  const files = input.files;
  const skillMd = isRecord(files) ? files['SKILL.md'] : undefined;
  if (!isRecord(files) || typeof skillMd !== 'string')
    throw new Error('Skill must contain SKILL.md');
  const decoded = Object.values(files).reduce<number>(
    (sum, file) => sum + (typeof file === 'string' ? Buffer.byteLength(file, 'base64') : 0),
    0,
  );
  if (decoded > SKILL_UPLOAD_BYTES) throw new Error('Skill upload limit exceeded (5 MB)');
  const { name } = skillFrontmatter({ 'SKILL.md': skillMd });
  if (!SKILL_NAME_PATTERN.test(name))
    throw new Error('SKILL.md name must use letters, numbers, hyphens or underscores');
  const [skill] = validateSkillFiles([{ name, files }], { installed: true });
  return workspaceOperation(
    context.store,
    requestId,
    { botId, files: skill.files, expectedSha256 },
    botId,
    async () => {
      const previous = (await context.store.skills(botId, true)).find((item) => item.name === name);
      if (previous?.bundled) throw new Error('Bundled Render skills cannot be replaced');
      if (previous && expectedSha256 === null)
        throw conflict(`A skill named ${name} is already installed. Confirm replacing it.`);
      if ((previous?.sha256 ?? null) !== expectedSha256)
        throw conflict('Installed skill changed. Review it and upload again.');
      await assertSkillsIdle(context, botId);
      const [result] = await context.store.installSkills(botId, [{ name, files: skill.files }], {
        source: 'upload',
      });
      return { botId, skill: result, replaced: !!previous };
    },
  );
}
