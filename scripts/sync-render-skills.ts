// Bundle the canonical Render catalog as data, without running its code.
// Usage: node scripts/sync-render-skills.ts /path/to/render-oss-skills-checkout
import { readFile, readdir, lstat, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
const root = process.argv[2];
if (!root) throw new Error('Pass a clean canonical Render skills checkout');
const revision = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
if (execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim())
  throw new Error('Source checkout must be clean');
const skills = [];
for (const name of (await readdir(join(root, 'skills'))).sort()) {
  if (!name.startsWith('render-')) continue;
  const files: Record<string, string> = {};
  async function walk(path = '') {
    for (const entry of (await readdir(join(root, 'skills', name, path))).sort()) {
      const relative = path ? `${path}/${entry}` : entry,
        full = join(root, 'skills', name, relative),
        stat = await lstat(full);
      if (stat.isSymbolicLink()) throw new Error(`Unexpected symlink: ${relative}`);
      if (stat.isDirectory()) await walk(relative);
      else if (stat.isFile()) files[relative] = (await readFile(full)).toString('base64');
    }
  }
  await walk();
  if (!files['SKILL.md']) throw new Error(`Missing SKILL.md: ${name}`);
  skills.push({
    name,
    files,
    source: 'https://github.com/render-oss/skills',
    revision,
    sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
  });
}
await mkdir(new URL('../src/skills/bundled/', import.meta.url), { recursive: true });
await writeFile(
  new URL('../src/skills/bundled/render.json', import.meta.url),
  JSON.stringify({ source: 'https://github.com/render-oss/skills', revision, skills }) + '\n',
);
await copyFile(join(root, 'LICENSE'), new URL('../src/skills/bundled/LICENSE', import.meta.url));
console.log(`Bundled ${skills.length} Render skills at ${revision}`);
