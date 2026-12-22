import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderCliEnvironment, CLI_PLACEHOLDER } from '../desktop/image/render-cli.ts';

test('guest CLI always uses a public placeholder and fixed HTTPS API, never an inherited key', () => {
  const parent = {
    RENDER_API_KEY: 'HOST_SECRET_CANARY',
    RENDER_HOST: 'https://attacker.example',
    RENDER_WORKSPACE: 'tea-selected',
    RENDER_CLI_CONFIG_PATH: '/tmp/shared-cli.yaml',
    HOME: '/home/bot',
    PATH: '/opt/bot-node/bin:/usr/bin:/bin',
  };
  const child = renderCliEnvironment(parent);
  assert.equal(child.RENDER_API_KEY, CLI_PLACEHOLDER);
  assert.equal(child.RENDER_HOST, 'https://api.render.com/v1/');
  assert.equal(child.RENDER_WORKSPACE, 'tea-selected');
  assert.equal(child.RENDER_CLI_CONFIG_PATH, '/home/bot/.render/cli.yaml');
  assert.equal(child.RENDER_CLI_CONFIG_DIR, '/home/bot/.render');
  assert.equal(child.RENDER_OUTPUT, 'json');
  assert.equal(child.RENDER_CLI_DISABLE_ANALYTICS, '1');
  assert.equal(child.HOME, '/home/bot');
  assert.ok(!JSON.stringify(child).includes('HOST_SECRET_CANARY'));
  assert.equal(parent.RENDER_API_KEY, 'HOST_SECRET_CANARY');
});

test('base images, existing snapshots, and new images all prepare the same CLI adapter', async () => {
  const read = (path: string) => readFile(new URL('../' + path, import.meta.url), 'utf8');
  const [bootstrap, image, docker, runner, snapshot] = await Promise.all([
    read('workspace/bootstrap.sh'),
    read('desktop/image/install.sh'),
    read('desktop/image/Dockerfile'),
    read('src/skills/runner.ts'),
    read('scripts/sandbox-snapshot.ts'),
  ]);
  // Installation is outside the base/image branch so old credential-free images upgrade too.
  assert.match(
    bootstrap,
    /fi\n\/opt\/bot-node\/bin\/node \/opt\/render-cli.ts --install-render-bots-cli/,
  );
  assert.match(image, /node \/opt\/render-cli.ts --install-render-bots-cli/);
  assert.match(docker, /COPY render-cli.ts \/opt\/render-cli.ts/);
  for (const host of [runner, snapshot]) assert.ok(host.includes("'/opt/render-cli.ts'"));
});
