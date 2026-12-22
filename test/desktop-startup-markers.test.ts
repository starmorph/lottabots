import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { desktopStartupObserver } from '../src/workspace/desktop-startup.ts';

void test('desktop startup markers survive stream fragmentation without exposing raw output', () => {
  const observer = desktopStartupObserver();
  assert.equal(observer.consume('SECRET password and path\nCOMPUTER_LAB_BOOT'), undefined);
  assert.equal(observer.consume('STRAP_FAILED browser '), undefined);
  assert.deepEqual(observer.consume('1\nSECRET stderr'), { stage: 'browser', exitCode: 1 });
  assert.equal(observer.consume('\nCOMPUTER_LAB_BOOTSTRAP_FAILED desktop 1\n'), undefined);
  assert.deepEqual(observer.failure, { stage: 'browser', exitCode: 1 });
});
void test('unrecognized stages, trailing source, invalid exits and oversized lines are discarded', () => {
  const observer = desktopStartupObserver();
  for (const line of [
    'COMPUTER_LAB_BOOTSTRAP_FAILED SECRET 1',
    'COMPUTER_LAB_BOOTSTRAP_FAILED browser 0',
    'COMPUTER_LAB_BOOTSTRAP_FAILED browser 256',
    'COMPUTER_LAB_BOOTSTRAP_FAILED browser 1 SECRET',
    'SECRET'.repeat(100) + 'COMPUTER_LAB_BOOTSTRAP_FAILED browser 1',
  ])
    assert.equal(observer.consume(line + '\n'), undefined);
  assert.deepEqual(observer.consume('COMPUTER_LAB_BOOTSTRAP_FAILED display 7\r\n'), {
    stage: 'display',
    exitCode: 7,
  });
});
void test('actual root and desktop EXIT traps preserve failures and emit only fixed stage metadata', async () => {
  const source = await readFile(new URL('../desktop/bootstrap.sh', import.meta.url), 'utf8');
  const traps = source.split('\n').filter((line) => line.trimStart().startsWith('trap '));
  assert.equal(traps.length, 2);
  for (const trap of traps) {
    const script = `set -euo pipefail\nBOOTSTRAP_STAGE=display\n${trap}\nexit 7`;
    await assert.rejects(promisify(execFile)('bash', ['-c', script]), (error: unknown) => {
      assert(error instanceof Error);
      assert('code' in error && error.code === 7);
      assert('stderr' in error && error.stderr === 'COMPUTER_LAB_BOOTSTRAP_FAILED display 7\n');
      return true;
    });
    const ok = await promisify(execFile)('bash', [
      '-c',
      `set -euo pipefail\nBOOTSTRAP_STAGE=display\n${trap}\ntrue`,
    ]);
    assert.equal(ok.stderr, '');
  }
});
