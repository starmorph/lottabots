import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentBundle } from '../src/sandbox-agent/bundle.ts';

test(
  'actual tail bridge waits for completion status to commit and drains the result',
  { timeout: 10000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'agent-tail-commit-'));
    await writeFile(join(directory, 'agent.mjs'), await agentBundle());
    const frame = '{"version":1,"type":"reply","id":1,"ok":true,"value":"done"}\n';
    await writeFile(join(directory, 'output'), frame);
    await writeFile(join(directory, 'done'), '');
    const child = spawn(
      process.execPath,
      [join(directory, 'agent.mjs'), '--tail', directory, String(process.pid)],
      { env: {}, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      await rm(directory, { recursive: true, force: true });
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    const reading = new Promise<void>((resolve) =>
      child.stdout.on('data', (data: string) => {
        output += data;
        resolve();
      }),
    );
    await reading;
    // A split write exposes exactly the producer race: the marker exists while
    // its contents are still empty. Give the real tail process time to inspect it.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(child.exitCode, null, 'an uncommitted marker is not a failure or success');
    await writeFile(join(directory, 'done'), '0');
    assert.equal(await exited, 0);
    assert.equal(output, frame);
  },
);
