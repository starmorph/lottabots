import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeDesktopExec } from '../src/workspace/desktop-exec.ts';

const ended = () => new Error('Sandbox exec stream ended without a terminal event.');
const identity = { sessionId: 'session-a', sandboxId: 'sandbox-a' };
const stopped = { id: identity.sessionId, sandboxId: identity.sandboxId, stopped: true };
const output = async (_data: string) => {};

async function* interrupted(error: Error) {
  yield { type: 'output' as const, data: 'started' };
  throw error;
}

test('explicit stop reconciles the same session and sandbox after an incomplete exec stream', async () => {
  let reads = 0;
  const seen: string[] = [];
  const result = await consumeDesktopExec(interrupted(ended()), {
    ...identity,
    output: async (data) => {
      seen.push(data);
    },
    readState: async () => {
      reads++;
      return stopped;
    },
  });
  assert.deepEqual(result, { stopped: true });
  assert.equal(reads, 1);
  assert.deepEqual(seen, ['started']);
});

test('an incomplete stream remains a failure without authoritative matching stop state', async () => {
  for (const state of [
    null,
    {},
    { ...stopped, stopped: false },
    { ...stopped, stopped: 'true' },
    { ...stopped, id: 'new-session' },
    { ...stopped, sandboxId: 'new-sandbox' },
  ]) {
    const error = ended();
    await assert.rejects(
      consumeDesktopExec(interrupted(error), {
        ...identity,
        output,
        readState: async () => state,
      }),
      (actual) => actual === error,
    );
  }
});

test('an unavailable or unauthorized status read preserves the original stream failure', async () => {
  const error = ended();
  let reads = 0;
  await assert.rejects(
    consumeDesktopExec(interrupted(error), {
      ...identity,
      output,
      readState: async () => {
        reads++;
        throw new Error('Unauthorized');
      },
    }),
    (actual) => actual === error,
  );
  assert.equal(reads, 1);
});

test('other stream failures are never treated as successful stop', async () => {
  for (const message of ['Unauthorized', 'connection reset', 'command failed']) {
    const error = new Error(message);
    let reads = 0;
    await assert.rejects(
      consumeDesktopExec(interrupted(error), {
        ...identity,
        output,
        readState: async () => {
          reads++;
          return stopped;
        },
      }),
      (actual) => actual === error,
    );
    assert.equal(reads, 0);
  }
});

test('output-handler failures are not confused with an incomplete stream and close the iterator', async () => {
  const error = ended();
  let closed = false,
    reads = 0;
  async function* stream() {
    try {
      yield { type: 'output' as const, data: 'ready' };
    } finally {
      closed = true;
    }
  }
  await assert.rejects(
    consumeDesktopExec(stream(), {
      ...identity,
      output: async () => {
        throw error;
      },
      readState: async () => {
        reads++;
        return stopped;
      },
    }),
    (actual) => actual === error,
  );
  assert.equal(reads, 0);
  assert.equal(closed, true);
});

test('normal exit codes are preserved without reading stop state', async () => {
  for (const exitCode of [0, 1, 124]) {
    async function* stream() {
      yield { type: 'exit' as const, exit_code: exitCode };
    }
    assert.deepEqual(
      await consumeDesktopExec(stream(), {
        ...identity,
        output,
        readState: async () => {
          throw new Error('Unexpected status read');
        },
      }),
      { stopped: false, exitCode },
    );
  }
});
