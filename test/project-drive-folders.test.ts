import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const guest = fileURLToPath(new URL('../workspace/project-drive.ts', import.meta.url));

test('two sandboxes keep distinct drafts and share projects and references across replacement', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'project-folders-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const drive = join(root, 'drive');
  await mkdir(drive);
  await writeFile(join(drive, 'handoff.txt'), 'previous handoff');
  async function start(sandbox: string, bot?: string) {
    const workspace = join(root, sandbox);
    await mkdir(workspace);
    await symlink(drive, join(workspace, 'shared'));
    await run(process.execPath, [guest, drive, workspace, ...(bot ? [bot] : [])]);
    return workspace;
  }
  const [writer, reader] = await Promise.all([start('first', 'writer'), start('second', 'reader')]);
  await writeFile(join(writer, 'my-work', 'draft.txt'), 'writer draft');
  await writeFile(join(reader, 'my-work', 'draft.txt'), 'reader draft');
  for (const folder of ['projects', 'knowledge']) {
    await writeFile(join(writer, 'shared', folder, 'team.txt'), folder);
    assert.equal(await readFile(join(reader, 'shared', folder, 'team.txt'), 'utf8'), folder);
  }
  const replacement = await start('third', 'writer');
  assert.equal(await readFile(join(replacement, 'my-work', 'draft.txt'), 'utf8'), 'writer draft');
  assert.equal(await readFile(join(reader, 'my-work', 'draft.txt'), 'utf8'), 'reader draft');
  assert.equal(await readFile(join(reader, 'shared', 'handoff.txt'), 'utf8'), 'previous handoff');
  const olderCoordinator = await start('legacy');
  assert.deepEqual(await readdir(olderCoordinator), ['shared']);
  await assert.rejects(start('invalid', '../elsewhere'));
  await rm(join(drive, 'bots'), { recursive: true });
  await symlink(root, join(drive, 'bots'));
  await assert.rejects(start('collision', 'redirected'));
  assert.ok(!(await readdir(root)).includes('redirected'));
});
