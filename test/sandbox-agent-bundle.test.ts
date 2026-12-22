import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const moduleUrl = new URL('../src/sandbox-agent/bundle.ts', import.meta.url).href;

function hostedBundle(path: string) {
  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'vite' || specifier === 'rolldown') throw new Error('Runtime imported a compiler');
  return next(specifier, context);
}});
const { agentBundle } = await import(${JSON.stringify(moduleUrl)});
process.stdout.write(await agentBundle());`,
    ],
    {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        RENDER: 'true',
        SANDBOX_AGENT_BUNDLE: path,
      },
    },
  );
}

test('hosted agent loads its build artifact without a runtime compiler', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hosted-agent-bundle-'));
  try {
    const artifact = join(directory, 'agent.mjs');
    const code = 'export const builtAgent = true;\n';
    await writeFile(artifact, code);
    const result = hostedBundle(artifact);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, code);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('missing or empty hosted artifacts fail without compiling a replacement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'missing-agent-bundle-'));
  try {
    const artifact = join(directory, 'agent.mjs');
    for (const exists of [false, true]) {
      if (exists) await writeFile(artifact, ' \n');
      const result = hostedBundle(artifact);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Sandbox agent build artifact is unavailable/);
      assert.doesNotMatch(result.stderr, /Runtime imported a compiler/);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
