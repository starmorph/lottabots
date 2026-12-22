import { record, isRecord } from '../../shared/contracts/validation.ts';
export type Skill = {
  name: string;
  description?: string;
  files: Record<string, string>;
  sha256: string;
  source?: string;
  revision?: string | null;
  bundled?: boolean;
  installedAt?: number;
};
import { parseDocument } from 'yaml';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
export const SKILLS_CLI_VERSION = '1.7.6';
export const SKILL_BYTES_LIMIT = 12_000_000;
const bundleValue: unknown = JSON.parse(
  await readFile(new URL('./bundled/render.json', import.meta.url), 'utf8'),
);
const bundle = record(bundleValue);
if (!Array.isArray(bundle.skills)) throw new Error('Invalid bundled skill catalog');
const parsedBundledSkills: Skill[] = bundle.skills.map((value: unknown) => {
  const skill = record(value);
  if (
    typeof skill.name !== 'string' ||
    typeof skill.sha256 !== 'string' ||
    typeof skill.source !== 'string' ||
    typeof skill.revision !== 'string' ||
    !isRecord(skill.files)
  )
    throw new Error('Invalid bundled skill');
  const files: Record<string, string> = {};
  for (const [path, content] of Object.entries(skill.files)) {
    if (typeof content !== 'string') throw new Error('Invalid bundled skill file');
    files[path] = content;
  }
  return {
    name: skill.name,
    sha256: skill.sha256,
    source: skill.source,
    revision: skill.revision,
    files,
  };
});
export const bundledSkills = parsedBundledSkills.map((s) => ({
  ...s,
  description: skillFrontmatter(s.files).description,
  bundled: true,
}));
export const safePath = (path: unknown): path is string =>
  typeof path === 'string' &&
  path.length <= 240 &&
  path
    .split('/')
    .every((p) => /^[a-zA-Z0-9_. -]+$/.test(p) && p !== '.' && p !== '..' && !p.startsWith('.'));
export function normalizeInstall(input: unknown) {
  const args = record(input);
  let source = args.source;
  if (typeof source !== 'string' || source.length > 500 || source.trim() !== source)
    throw new Error('Provide a public skill source');
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_./-]+)?$/.test(source)) {
    let url;
    try {
      url = new URL(source);
    } catch {
      throw new Error('Use owner/repo or a public HTTPS skill URL');
    }
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.port ||
      ![
        'github.com',
        'gitlab.com',
        'skills.sh',
        'www.skills.sh',
        'raw.githubusercontent.com',
      ].includes(url.hostname)
    )
      throw new Error(
        'Supported skill sources: public GitHub, GitLab, or skills.sh URLs without credentials or query strings',
      );
  }
  const skills = args.skills ?? ['*'];
  if (
    !Array.isArray(skills) ||
    skills.length < 1 ||
    skills.length > 30 ||
    !skills.every(
      (s: unknown): s is string =>
        typeof s === 'string' && (s === '*' || /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,99}$/.test(s)),
    )
  )
    throw new Error('Invalid skill selection');
  return { source, skills };
}
export function validateSkillFiles(items: unknown, { installed = false } = {}) {
  if (!Array.isArray(items) || items.length > 60) throw new Error('Too many skills');
  let total = 0,
    count = 0;
  const names = new Set();
  return items.map((value: unknown) => {
    const item = record(value);
    if (
      typeof item.name !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(item.name) ||
      names.has(item.name)
    )
      throw new Error('Invalid or duplicate skill name');
    names.add(item.name);
    if (installed && bundledSkills.some((s) => s.name === item.name))
      throw new Error('Installed skills cannot replace bundled Render skills');
    if (!isRecord(item.files) || !Object.hasOwn(item.files, 'SKILL.md'))
      throw new Error('Skill must contain SKILL.md');
    const files: Record<string, string> = {};
    for (const path of Object.keys(item.files).sort()) {
      const value = item.files[path];
      if (
        !safePath(path) ||
        typeof value !== 'string' ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
      )
        throw new Error('Invalid skill file');
      const bytes = Buffer.from(value, 'base64');
      total += bytes.length;
      count++;
      if (bytes.length > 2_000_000 || total > SKILL_BYTES_LIMIT || count > 1000)
        throw new Error('Skill file limit exceeded');
      files[path] = value;
    }
    const metadata = skillFrontmatter(files);
    return {
      name: item.name,
      description: metadata.description,
      files,
      sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    };
  });
}
export function skillFrontmatter(files: Record<string, string>) {
  const markdown = Buffer.from(files['SKILL.md'], 'base64').toString('utf8');
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
  if (!header || header.length > 64000 || markdown.includes('\0'))
    throw new Error('Invalid SKILL.md frontmatter');
  try {
    const document = parseDocument(header, { schema: 'failsafe', uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw new Error('Malformed metadata');
    const value: unknown = document.toJS({ maxAliasCount: 0 });
    const metadata = record(value);
    if (
      typeof metadata?.name !== 'string' ||
      !metadata.name.trim() ||
      typeof metadata.description !== 'string' ||
      !metadata.description.trim()
    )
      throw new Error('Name and description must be strings');
    return { name: metadata.name.trim(), description: metadata.description.trim() };
  } catch {
    throw new Error('Invalid SKILL.md frontmatter: readable name and description required');
  }
}
export function skillSummary(skill: Skill) {
  const description = skill.description ?? skillFrontmatter(skill.files).description;
  return {
    name: skill.name,
    description: description.slice(0, 350),
    source: skill.source,
    revision: skill.revision ?? null,
    sha256: skill.sha256,
    bundled: !!skill.bundled,
    installedAt: skill.installedAt ?? null,
  };
}
export function readSkillFile(skill: Skill, path = 'SKILL.md') {
  if (!safePath(path) || !Object.hasOwn(skill.files, path)) throw new Error('Skill file not found');
  const bytes = Buffer.from(skill.files[path], 'base64');
  return {
    ...skillSummary(skill),
    path,
    content: bytes.toString('utf8').slice(0, 60000),
    truncated: bytes.length > 60000,
    files: Object.keys(skill.files),
  };
}
