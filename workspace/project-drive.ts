// Run once during sandbox setup, as the unprivileged bot user.
import { lstatSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

const [mount, workspace, botId] = process.argv.slice(2);
if (botId !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(botId))
  throw new Error('Invalid project drive bot ID');

function ensureDirectory(name: string) {
  try {
    mkdirSync(name);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    if (!lstatSync(name).isDirectory()) throw new Error(`Expected a drive directory at ${name}`);
  }
}

process.chdir(mount);
const root = realpathSync('.');
ensureDirectory('knowledge');
ensureDirectory('projects');
if (botId !== undefined) {
  ensureDirectory('bots');
  process.chdir('bots');
  // Hold the actual directory as cwd before creating a child on this writable drive.
  if (realpathSync('.') !== join(root, 'bots')) throw new Error('Invalid drive bots directory');
  ensureDirectory(botId);
  symlinkSync(join('shared', 'bots', botId), join(workspace, 'my-work'));
}
