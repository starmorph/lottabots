import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { agentBundle } from '../src/sandbox-agent/bundle.ts';
import { runAgentLoop } from '../src/agent/loop.ts';
import type { AgentLoopOptions } from '../src/agent/loop.ts';

test('portable loop completes chat using host media validation without starting a desktop', async () => {
  let validated = 0;
  let started = 0;
  const options: AgentLoopOptions = {
    getState: async () => ({ mode: 'agent', epoch: 0, prompt: 'Hello' }),
    event: async () => {},
    action: async () => assert.fail('Chat cannot operate the desktop'),
    tool: async () => assert.fail('Chat cannot run a tool'),
    modelRequest: async () => ({
      content: [{ type: 'text', text: 'Hello back' }],
      stop_reason: 'end_turn',
    }),
    validateMedia: async () => {
      validated++;
    },
    executeComputer: async () => assert.fail('Chat cannot execute computer actions'),
    startComputer: async () => {
      started++;
      return {};
    },
  };
  assert.equal(await runAgentLoop(options), 'Hello back');
  assert.equal(validated, 1);
  assert.equal(started, 0);
});

test('portable loop rejects media before any model generation', async () => {
  await assert.rejects(
    runAgentLoop({
      getState: async () => ({ mode: 'agent', epoch: 0 }),
      event: async () => {},
      action: async () => ({}),
      tool: async () => ({}),
      modelRequest: async () => assert.fail('Invalid media must not reach the model'),
      validateMedia: async () => {
        throw new Error('Invalid PDF');
      },
      executeComputer: async () => ({ jpeg: '' }),
    }),
    /Invalid PDF/,
  );
});

test('chat persists one ready checkpoint while attachment loading retains its recovery checkpoint', async () => {
  for (const attachments of [[], [{ id: 'artifact-one', name: 'note.txt' }]]) {
    const checkpoints: boolean[] = [];
    await runAgentLoop({
      getState: async () => ({ mode: 'agent', epoch: 0, attachments }),
      event: async () => {},
      action: async () => ({}),
      tool: async () => {
        assert.deepEqual(checkpoints, [false]);
        return { modelContent: [{ type: 'text', text: 'File contents' }] };
      },
      modelRequest: async () => {
        assert.deepEqual(checkpoints, attachments.length ? [false, true] : [true]);
        return { content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' };
      },
      recovery: {
        load: async () => null,
        checkpoint: async (value) => {
          checkpoints.push(value.attachmentsLoaded);
        },
        run: async (_key, _input, fn) => fn(),
      },
      validateMedia: async () => {},
      executeComputer: async () => ({ jpeg: '' }),
    });
  }
});

test('guest bundle runs standalone with Node and does not inline host environment secrets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'render-bots-agent-bundle-'));
  const previous = process.env.SANDBOX_AGENT_BUNDLE_TEST_SECRET;
  process.env.SANDBOX_AGENT_BUNDLE_TEST_SECRET = 'must-not-be-inlined-582193';
  try {
    const entry = join(directory, 'entry.ts');
    const source = fileURLToPath(new URL('../src/agent/loop.ts', import.meta.url));
    await writeFile(
      entry,
      `import { runAgentLoop } from ${JSON.stringify(source)};
const result = await runAgentLoop({
  getState: async () => ({mode:'agent', epoch:0}),
  action: async () => ({}), tool: async () => ({}), event: async () => {},
  modelRequest: async () => ({content:[{type:'text',text:'standalone'}],stop_reason:'end_turn'}),
  validateMedia: async () => {}, executeComputer: async () => ({jpeg:''})
});
process.stdout.write(JSON.stringify(result));
`,
    );
    const code = await agentBundle(entry);
    assert.ok(!code.includes(process.env.SANDBOX_AGENT_BUNDLE_TEST_SECRET));
    assert.ok(!code.includes('createModelClient'));
    assert.ok(!code.includes('BRIDGE_SECRET'));
    assert.ok(!code.includes('sharp'));
    const executable = join(directory, 'agent.mjs');
    await writeFile(executable, code);
    const result = spawnSync(process.execPath, [executable], {
      cwd: directory,
      env: {},
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '"standalone"');
  } finally {
    if (previous === undefined) delete process.env.SANDBOX_AGENT_BUNDLE_TEST_SECRET;
    else process.env.SANDBOX_AGENT_BUNDLE_TEST_SECRET = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
