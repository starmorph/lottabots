import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { GitTransferLimitError, withGitDownload } from '../src/github/transfer.ts';

test('Git downloads are private, complete before delivery, and removed after delivery', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'git-transfer-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const delivered = await withGitDownload(
    new Response('pack-data'),
    async (path, size) => {
      assert.equal(size, 9);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
      return readFile(path, 'utf8');
    },
    { directory },
  );
  assert.equal(delivered, 'pack-data');
  assert.deepEqual(await readdir(directory), []);
});

test('oversized and interrupted Git downloads never deliver and remove their temporary data', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'git-transfer-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let cancelled = false;
  const oversized = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  const neverDeliver = async () => {
    assert.fail('incomplete pack must not be delivered');
  };
  await assert.rejects(
    withGitDownload(oversized, neverDeliver, { limit: 5, directory }),
    GitTransferLimitError,
  );
  assert.equal(cancelled, true);
  assert.deepEqual(await readdir(directory), []);
  let pulls = 0;
  const interrupted = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++) controller.error(new Error('download interrupted'));
        else controller.enqueue(new Uint8Array(4));
      },
    }),
  );
  await assert.rejects(
    withGitDownload(interrupted, neverDeliver, { directory }),
    /download interrupted/,
  );
  assert.deepEqual(await readdir(directory), []);
});

test('failed final authorization or delivery also removes private Git data', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'git-transfer-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(
    withGitDownload(
      new Response('pack-data'),
      async () => {
        throw new Error('authorization revoked');
      },
      { directory },
    ),
    /authorization revoked/,
  );
  assert.deepEqual(await readdir(directory), []);
});
