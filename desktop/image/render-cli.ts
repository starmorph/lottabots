#!/opt/bot-node/bin/node
// Guest-only CLI adapter. The broker supplies authorization on outbound HTTPS;
// this public placeholder is deliberately not a usable Render credential.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CLI_VERSION = '2.44.0';
export const CLI_PLACEHOLDER = 'render-bots-broker-placeholder';
const archiveHash = '7c4c81b8a5291176d9cebd5c716bf06dab31e258559eb60abded8844ddd3754d';
const binaryHash = '0ae7b459d76c9f08861efa27841ed67ad61a51bee62d7144a0e812bca52da5ce';
const binary = '/opt/render-cli/render';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function renderCliEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    RENDER_API_KEY: CLI_PLACEHOLDER,
    RENDER_HOST: 'https://api.render.com/v1/',
    RENDER_CLI_CONFIG_DIR: '/home/bot/.render',
    RENDER_CLI_CONFIG_PATH: '/home/bot/.render/cli.yaml',
    RENDER_OUTPUT: 'json',
    RENDER_CLI_DISABLE_ANALYTICS: '1',
    DO_NOT_TRACK: '1',
    CI: '1',
  };
}

export async function installRenderCli() {
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid?.() !== 0)
    throw new Error('Render CLI installation requires the amd64 Linux image builder');
  let installed = false;
  try {
    const stat = await lstat(binary);
    installed =
      stat.isFile() && !stat.isSymbolicLink() && digest(await readFile(binary)) === binaryHash;
  } catch {
    /* A fresh base image has no CLI. */
  }
  if (!installed) {
    const dir = await mkdtemp(join(tmpdir(), 'render-cli-'));
    try {
      const response = await fetch(
        `https://github.com/render-oss/cli/releases/download/v${CLI_VERSION}/cli_${CLI_VERSION}_linux_amd64.zip`,
        {
          signal: AbortSignal.timeout(90_000),
        },
      );
      if (!response.ok) throw new Error('Render CLI download failed');
      const archive = new Uint8Array(await response.arrayBuffer());
      if (digest(archive) !== archiveHash) throw new Error('Render CLI archive checksum mismatch');
      await writeFile(join(dir, 'cli.zip'), archive, { mode: 0o600 });
      // Extract only the pinned executable and license, never archive paths or symlinks.
      const result = spawnSync(
        'python3',
        [
          '-c',
          'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); open(sys.argv[2],"wb").write(z.read(sys.argv[3])); open(sys.argv[4],"wb").write(z.read("LICENSE"))',
          join(dir, 'cli.zip'),
          join(dir, 'render'),
          `cli_v${CLI_VERSION}`,
          join(dir, 'LICENSE'),
        ],
        { timeout: 30_000 },
      );
      if (result.status !== 0 || digest(await readFile(join(dir, 'render'))) !== binaryHash)
        throw new Error('Render CLI executable checksum mismatch');
      await mkdir('/opt/render-cli', { recursive: true, mode: 0o755 });
      // /tmp and /opt may be different mounts. Rename only within the destination.
      await copyFile(join(dir, 'render'), `${binary}.next`);
      await chmod(`${binary}.next`, 0o755);
      await rename(`${binary}.next`, binary);
      await copyFile(join(dir, 'LICENSE'), '/opt/render-cli/LICENSE');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  await chmod('/opt/render-cli.ts', 0o755);
  await rm('/opt/bot-node/bin/render', { force: true });
  await symlink('/opt/render-cli.ts', '/opt/bot-node/bin/render');
}

if (import.meta.main) {
  if (process.argv[2] === '--install-render-bots-cli') await installRenderCli();
  else {
    // Keep execution in the existing command process group, with no retries.
    const result = spawnSync(binary, process.argv.slice(2), {
      env: renderCliEnvironment(process.env),
      stdio: 'inherit',
      timeout: 115_000,
    });
    if (result.error || result.signal) {
      console.error(
        'Render CLI execution was interrupted; its outcome may be unknown. Do not automatically retry.',
      );
      process.exitCode = 1;
    } else process.exitCode = result.status ?? 1;
  }
}
