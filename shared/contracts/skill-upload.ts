/** Decoded bytes accepted from one manual skill upload. */
export const SKILL_UPLOAD_BYTES = 5_000_000;
/** Request body limit: base64 of SKILL_UPLOAD_BYTES plus JSON framing. */
export const SKILL_UPLOAD_REQUEST_BYTES = 7_000_000;
export const SKILL_UPLOAD_FILE_BYTES = 2_000_000;
export const SKILL_UPLOAD_FILES = 1000;
export const SKILL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;

export type PickedSkillFile = { path: string; bytes: Uint8Array };
export type PreparedSkillUpload = {
  name: string;
  description: string;
  files: Record<string, string>;
  bytes: number;
};

const IGNORED_SEGMENTS = new Set(['node_modules', '__pycache__', '__MACOSX']);

/** Splits a picked or archived path into segments, rejecting paths that escape the skill. */
export function skillPathSegments(path: string) {
  const segments = path.replaceAll('\\', '/').split('/').filter(Boolean);
  if (path.startsWith('/') || segments.some((part) => part === '..' || part.includes('\0')))
    throw new Error(`Unsupported file path: ${path}`);
  return segments;
}

/** Hidden files, macOS archive metadata and dependency folders never belong in a skill. */
export function isIgnoredSkillPath(segments: readonly string[]) {
  return (
    !segments.length || segments.some((part) => part.startsWith('.') || IGNORED_SEGMENTS.has(part))
  );
}

function base64(bytes: Uint8Array) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function frontmatterValue(header: string, key: string) {
  const lines = header.split(/\r?\n/);
  const index = lines.findIndex((line) => new RegExp(`^${key}\\s*:`).test(line));
  if (index < 0) return '';
  const inline = lines[index].replace(new RegExp(`^${key}\\s*:\\s*`), '').trim();
  if (inline && !/^[>|][+-]?$/.test(inline)) return inline.replace(/^(['"])(.*)\1$/, '$2').trim();
  const folded: string[] = [];
  for (const line of lines.slice(index + 1)) {
    if (!/^\s+\S/.test(line)) break;
    folded.push(line.trim());
  }
  return folded.join(' ').trim();
}

/** Reads the name and description a SKILL.md declares. The server parses the
 * YAML authoritatively; this gives the uploader an early, specific error. */
export function readSkillMetadata(markdown: string) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1];
  if (!header)
    throw new Error('SKILL.md must start with --- frontmatter containing name and description.');
  const name = frontmatterValue(header, 'name'),
    description = frontmatterValue(header, 'description');
  if (!name || !description)
    throw new Error('SKILL.md frontmatter needs both a name and a description.');
  if (!SKILL_NAME_PATTERN.test(name))
    throw new Error(
      `Skill name “${name}” can use only letters, numbers, hyphens and underscores (up to 100).`,
    );
  return { name, description };
}

/** Turns a picked SKILL.md, or every file of an unpacked skill archive, into an upload payload.
 * A single top-level folder is dropped, and hidden or dependency folders are skipped. */
export function prepareSkillUpload(picked: readonly PickedSkillFile[]): PreparedSkillUpload {
  if (!picked.length) throw new Error('Choose a SKILL.md, .zip or .skill file.');
  const entries = picked
    .map(({ path, bytes }) => ({ segments: skillPathSegments(path), bytes }))
    .filter((entry) => !isIgnoredSkillPath(entry.segments));
  const [first] = entries;
  if (!first) throw new Error('The skill needs a SKILL.md at its top level.');
  const root = first.segments.length > 1 ? first.segments[0] : undefined;
  const nested =
    root !== undefined &&
    entries.every((entry) => entry.segments[0] === root && entry.segments.length > 1);
  const files: Record<string, string> = {};
  let total = 0;
  for (const entry of entries) {
    const path = (nested ? entry.segments.slice(1) : entry.segments).join('/');
    if (entry.bytes.length > SKILL_UPLOAD_FILE_BYTES)
      throw new Error(`${path} is larger than 2 MB.`);
    total += entry.bytes.length;
    if (total > SKILL_UPLOAD_BYTES) throw new Error('The skill is larger than 5 MB.');
    files[path] = base64(entry.bytes);
  }
  if (Object.keys(files).length > SKILL_UPLOAD_FILES)
    throw new Error('A skill can contain at most 1,000 files.');
  if (!files['SKILL.md']) {
    const [only, ...rest] = Object.keys(files);
    // A single Markdown file is the skill itself, whatever it was named on disk.
    if (picked.length !== 1 || rest.length || !only?.toLowerCase().endsWith('.md'))
      throw new Error('The skill needs a SKILL.md at its top level.');
    files['SKILL.md'] = files[only];
    delete files[only];
  }
  const markdown = new TextDecoder().decode(
    Uint8Array.from(atob(files['SKILL.md']), (char) => char.charCodeAt(0)),
  );
  const { name, description } = readSkillMetadata(markdown);
  return { name, description, files, bytes: total };
}
