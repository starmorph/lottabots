import type { Store } from '../store.ts';
import { skillFrontmatter, validateSkillFiles } from '../skills/catalog.ts';
import type { normalizeBotCustomization } from '../../shared/contracts/bot-customization.ts';

// Runs inside the caller's transaction, alongside the profile update and receipt.
export async function editBotSkills(
  store: Store,
  sourceBotId: string,
  botId: string,
  input: Pick<
    ReturnType<typeof normalizeBotCustomization>,
    'saveSkills' | 'copySkills' | 'removeSkills'
  >,
  provenance: { taskId: string; callId: string },
) {
  if (!input.saveSkills.length && !input.copySkills.length && !input.removeSkills.length) return;
  const active = await store.query(
    `SELECT o.task_id FROM skill_operations o JOIN tasks t ON t.id=o.task_id WHERE t.bot_id=$1 AND o.json->>'status' IN ('reserved','running') AND t.json->>'status' IN ('queued','dispatching','running') LIMIT 1`,
    [botId],
  );
  if (active.length)
    throw new Error(
      'Wait for the target bot’s active sandbox operation before changing its skills',
    );
  const target = await store.skills(botId, true);
  const names = [...input.saveSkills.map((skill) => skill.name), ...input.removeSkills];
  if (names.some((name) => target.some((skill) => skill.name === name && skill.bundled)))
    throw new Error('Bundled Render skills cannot be edited or removed');
  const source = input.copySkills.length ? await store.skills(sourceBotId, true) : [];
  const copies = input.copySkills
    .map((name) => {
      const skill = source.find((skill) => skill.name === name);
      if (!skill) throw new Error(`Skill is not installed for this bot: ${name}`);
      return skill;
    })
    .filter((skill) => !skill.bundled);
  for (const name of input.removeSkills) {
    if (!target.some((skill) => skill.name === name)) throw new Error(`Skill not found: ${name}`);
    await store.query('DELETE FROM bot_skills WHERE bot_id=$1 AND name=$2', [botId, name]);
  }
  const saved = input.saveSkills.map((skill) => {
    const previous = target.find((item) => item.name === skill.name);
    if (previous?.sha256 !== skill.expectedSha256)
      throw new Error(
        'Skill changed. Read read_skill and supply its current expectedSha256 before editing.',
      );
    const files = { ...previous?.files, 'SKILL.md': Buffer.from(skill.content).toString('base64') };
    if (skillFrontmatter(files).name !== skill.name)
      throw new Error('Skill frontmatter name must match the skill name');
    return { name: skill.name, files };
  });
  // Validate the complete final catalog before writing any added/replaced skill.
  const replaced = new Set([...saved, ...copies].map((skill) => skill.name));
  validateSkillFiles(
    [
      ...target.filter(
        (skill) =>
          !skill.bundled && !replaced.has(skill.name) && !input.removeSkills.includes(skill.name),
      ),
      ...saved,
      ...copies,
    ],
    { installed: true },
  );
  // Remove replaced rows after final validation so intermediate replacement
  // sizes cannot exceed the catalog limit when the final result fits.
  if (replaced.size)
    await store.query('DELETE FROM bot_skills WHERE bot_id=$1 AND name=ANY($2::text[])', [
      botId,
      [...replaced],
    ]);
  if (saved.length) await store.installSkills(botId, saved, { ...provenance, source: 'chat' });
  for (const skill of copies)
    await store.installSkills(botId, [skill], {
      ...provenance,
      source: skill.source,
      revision: skill.revision ?? undefined,
    });
}
