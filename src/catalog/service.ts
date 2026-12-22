import { recoveryHash } from '../recovery/service.ts';
import { randomUUID } from 'node:crypto';
import { normalizeBotProfile } from '../../shared/contracts/bot-profile.ts';
import { normalizeEnabledTools } from '../../shared/contracts/tool-capability.ts';
import { normalizeRoutine } from '../../shared/contracts/routine.ts';
import type {
  BotTemplatePackage,
  CatalogPayload,
  CatalogRevision,
} from '../../shared/contracts/workspace-catalog.ts';
import { validateSkillFiles } from '../skills/catalog.ts';
import { assertSkillsIdle } from '../skills/idle.ts';
import { text, type Store } from '../store.ts';
import type { RoutineService } from '../routines/service.ts';
import { catalogList, catalogRead, catalogWrite, workspaceOperation } from './repository.ts';
import { fields, identifier, names, revision } from './validation.ts';

type Context = {
  store: Store;
  routines: RoutineService;
  desktop: (botId: string) => { skillBusy?: unknown } | undefined;
};

export function parseTemplate(value: unknown): BotTemplatePackage {
  const input = fields(value, ['format', 'version', 'profile', 'skills', 'routines']);
  if (
    input.format !== 'render-bots-template' ||
    input.version !== 1 ||
    JSON.stringify(input).length > 2_000_000
  )
    throw new Error('Unsupported template format or size');
  const profile = normalizeBotProfile(
    fields(input.profile, ['name', 'instructions', 'avatar', 'enabledTools']),
  );
  if (
    !Array.isArray(input.skills) ||
    input.skills.length > 20 ||
    !Array.isArray(input.routines) ||
    input.routines.length > 20
  )
    throw new Error('Templates support up to 20 skills and 20 routines');
  const skills = validateSkillFiles(input.skills, { installed: true }).map(
    ({ name, files, sha256 }) => ({ name, files, sha256 }),
  );
  const routines = input.routines.map((value: unknown) => {
    const routine = normalizeRoutine(value);
    if (routine.artifactIds.length)
      throw new Error('Templates cannot contain private artifact references');
    return { ...routine, enabled: false };
  });
  return {
    format: 'render-bots-template',
    version: 1,
    profile: { ...profile, enabledTools: profile.enabledTools ?? [] },
    skills,
    routines,
  };
}

export async function publishCatalog(
  context: Context,
  kind: 'template' | 'skill',
  value: unknown,
  requestId: string,
) {
  const input = fields(value, [
    'id',
    'expectedRevision',
    'botId',
    'label',
    'description',
    'skillNames',
    'routineIds',
    'skillName',
  ]);
  const botId = identifier(input.botId, 'Bot ID');
  return workspaceOperation(context.store, requestId, { kind, input }, botId, async () => {
    const bot = await context.store.bot(botId);
    const expected = revision(input.expectedRevision ?? 0);
    const id = input.id === undefined ? randomUUID() : identifier(input.id);
    if (expected && (await catalogRead(context.store, id)).kind !== kind)
      throw new Error('Library item kind changed');
    let payload: CatalogPayload;
    if (kind === 'template') {
      const selectedSkills = names(input.skillNames ?? [], 20);
      const installed = await context.store.skills(botId, true);
      const skills = selectedSkills.map((name) => {
        const skill = installed.find((item) => item.name === name && !item.bundled);
        if (!skill)
          throw new Error('Select installed custom skills; bundled skills are already included');
        return { name: skill.name, files: skill.files, sha256: skill.sha256 };
      });
      const routines = await Promise.all(
        names(input.routineIds ?? [], 20).map(async (id) => {
          const routine = await context.routines.get(botId, id);
          return {
            ...(routine.trigger ? { trigger: routine.trigger } : {}),
            name: routine.name,
            prompt: routine.prompt,
            expression: routine.expression,
            timeZone: routine.timeZone,
            enabled: false,
            misfire: routine.misfire,
            artifactIds: [],
          };
        }),
      );
      payload = {
        kind,
        template: parseTemplate({
          format: 'render-bots-template',
          version: 1,
          profile: {
            name: bot.name,
            instructions: bot.instructions,
            avatar: bot.avatar,
            enabledTools: bot.enabledTools,
          },
          skills,
          routines,
        }),
      };
    } else {
      const skill = (await context.store.skills(botId, true)).find(
        (item) => item.name === input.skillName && !item.bundled,
      );
      if (!skill) throw new Error('Select an installed custom skill');
      if (JSON.stringify(skill.files).length > 2_000_000)
        throw new Error('Shared skill exceeds 2 MB');
      payload = { kind, skill: { name: skill.name, files: skill.files, sha256: skill.sha256 } };
    }
    return catalogWrite(
      context.store,
      {
        ...payload,
        id,
        revision: expected + 1,
        label: text(input.label, 'Label', 100),
        description: text(input.description, 'Description', 1000),
        published: true,
        createdAt: Date.now(),
      },
      expected,
    );
  });
}

export async function setCatalogPublished(store: Store, value: unknown, requestId: string) {
  const input = fields(value, ['id', 'expectedRevision', 'published']);
  if (typeof input.published !== 'boolean') throw new Error('Published must be a boolean');
  const published = input.published;
  return workspaceOperation(store, requestId, input, null, async () => {
    const previous = await catalogRead(store, identifier(input.id));
    return catalogWrite(
      store,
      { ...previous, revision: previous.revision + 1, createdAt: Date.now(), published },
      revision(input.expectedRevision),
    );
  });
}

async function selectedRevision(
  store: Store,
  id: unknown,
  version: unknown,
): Promise<CatalogRevision> {
  const key = identifier(id);
  if (!(await catalogRead(store, key)).published) throw new Error('Library item is unpublished');
  const item = await catalogRead(store, key, revision(version));
  if (!item.published) throw new Error('This library revision is unpublished');
  return item;
}

export async function importTemplate(
  context: Context,
  value: unknown,
  requestId: string,
  allowedTools?: readonly string[],
) {
  const input = fields(value, ['id', 'revision', 'package', 'name', 'enabledTools']);
  if ((input.id === undefined) === (input.package === undefined))
    throw new Error('Select a library template or an exported package');
  return workspaceOperation(context.store, requestId, input, null, async () => {
    let pkg: BotTemplatePackage;
    if (input.package !== undefined) pkg = parseTemplate(input.package);
    else {
      const item = await selectedRevision(context.store, input.id, input.revision);
      if (item.kind !== 'template') throw new Error('Select a bot template');
      pkg = parseTemplate(item.template);
    }
    const enabledTools = normalizeEnabledTools(input.enabledTools ?? []);
    if (
      enabledTools.some(
        (id) =>
          !pkg.profile.enabledTools?.includes(id) || (allowedTools && !allowedTools.includes(id)),
      )
    )
      throw new Error('Select only template tools available to the current task');
    const bot = await context.store.createBot(
      {
        ...pkg.profile,
        name: input.name === undefined ? pkg.profile.name : text(input.name, 'Name', 40),
        enabledTools,
      },
      `template:${recoveryHash(requestId)}`,
    );
    if (pkg.skills.length)
      await context.store.installSkills(bot.id, pkg.skills, {
        source: 'workspace-template',
        revision:
          input.id === undefined
            ? 'imported'
            : `${identifier(input.id)}@${revision(input.revision)}`,
      });
    for (const [index, routine] of pkg.routines.entries())
      await context.routines.operate(
        bot.id,
        'create',
        { ...routine, enabled: false },
        { requestId: `template:${bot.id}:${index}` },
      );
    await context.store.chat(
      bot.id,
      'assistant',
      `Hi, I’m ${bot.name}. Your template is ready. Any imported routines are paused.`,
    );
    return {
      botId: bot.id,
      name: bot.name,
      enabledTools,
      routinesPaused: pkg.routines.length,
      skills: pkg.skills.map(({ name }) => name),
    };
  });
}

export async function previewSkillSync(context: Context, value: unknown) {
  const input = fields(value, ['id', 'revision', 'botId']);
  const item = await selectedRevision(context.store, input.id, input.revision);
  if (item.kind !== 'skill') throw new Error('Select a shared skill');
  const botId = identifier(input.botId);
  const previous = (await context.store.skills(botId, true)).find(
    ({ name }) => name === item.skill.name,
  );
  if (previous?.bundled) throw new Error('Bundled skills cannot be replaced');
  const paths = new Set([...Object.keys(previous?.files ?? {}), ...Object.keys(item.skill.files)]);
  return {
    item,
    botId,
    expectedSha256: previous?.sha256 ?? null,
    files: [...paths]
      .sort()
      .filter((path) => previous?.files[path] !== item.skill.files[path])
      .map((path) => ({
        path,
        before: previous?.files[path] ?? null,
        after: item.skill.files[path] ?? null,
      })),
  };
}

export async function syncSharedSkill(context: Context, value: unknown, requestId: string) {
  const input = fields(value, ['id', 'revision', 'botId', 'expectedSha256']);
  const botId = identifier(input.botId);
  return workspaceOperation(context.store, requestId, input, botId, async () => {
    const preview = await previewSkillSync(context, {
      id: input.id,
      revision: input.revision,
      botId,
    });
    if (input.expectedSha256 !== preview.expectedSha256)
      throw new Error('Installed skill changed. Preview this update again.');
    await assertSkillsIdle(context, botId);
    const result = await context.store.installSkills(botId, [preview.item.skill], {
      source: `workspace-skill:${preview.item.id}`,
      revision: String(preview.item.revision),
    });
    return { botId, skill: result[0], revision: preview.item.revision };
  });
}

export { catalogList, catalogRead };
