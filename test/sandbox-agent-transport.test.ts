import test from 'node:test';
import assert from 'node:assert/strict';
import type { StreamClient } from '../src/sandbox-agent/stream-client.ts';
import { executeGuest } from '../src/sandbox-agent/transport.ts';
import { AgentRpcPeer } from '../src/sandbox-agent/peer.ts';
import { parseAgentRpcFrame, type AgentRpcFrame } from '../shared/contracts/agent-rpc.ts';

type Event =
  | { type: 'output'; stream: 'stdout' | 'stderr'; data: string }
  | { type: 'exit'; exit_code: number };
function fixture(
  reply: (frame: AgentRpcFrame, emit: (event: Event) => void) => void,
  readyInitially = false,
) {
  const commands: string[] = [];
  const uploads: { path: string; data: string }[] = [];
  const queued: Event[] = [];
  let next: (() => void) | undefined;
  let ended = false;
  let bundleCached = readyInitially;
  let residentReady = readyInitially;
  let failure: Error | undefined;
  const emit = (event: Event) => {
    queued.push(event);
    if (event.type === 'exit') ended = true;
    next?.();
  };
  const sandboxes: StreamClient = {
    async exec(_sandboxId, command, _ownerId, signal) {
      commands.push(command);
      if (!command.startsWith('timeout -k 5 1180'))
        return (async function* () {
          if (command.includes('AGENT_BUNDLE_CACHED'))
            yield {
              type: 'output' as const,
              stream: 'stdout' as const,
              data: bundleCached ? 'AGENT_BUNDLE_CACHED\n' : 'AGENT_BUNDLE_MISSING\n',
            };
          if (command.includes('nohup flock')) {
            residentReady = true;
            yield {
              type: 'output' as const,
              stream: 'stdout' as const,
              data: '00000000-0000-4000-8000-000000000000',
            };
          }
          yield { type: 'exit' as const, exit_code: 0 };
        })();
      ended = false;
      failure = undefined;
      if (!residentReady)
        return (async function* () {
          yield {
            type: 'output' as const,
            stream: 'stdout' as const,
            data: 'AGENT_CHANNEL_NOT_READY\n',
          };
          yield { type: 'exit' as const, exit_code: 0 };
        })();
      emit({
        type: 'output',
        stream: 'stdout',
        data: 'AGENT_CHANNEL_READY 00000000-0000-4000-8000-000000000000\n',
      });
      signal?.addEventListener(
        'abort',
        () => {
          failure = new Error('SDK transport URL with secret');
          next?.();
        },
        { once: true },
      );
      return (async function* () {
        while (true) {
          if (failure) throw failure;
          const event = queued.shift();
          if (event) {
            yield event;
            continue;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            next = resolve;
          });
        }
      })();
    },
    async upload(_sandboxId, path, data) {
      assert.equal(typeof data, 'string');
      if (typeof data !== 'string') throw new Error('string upload required');
      uploads.push({ path, data });
      if (path.startsWith('/opt/render-bot-agent-bundles/')) bundleCached = true;
      if (/\/in-[a-f0-9-]{36}-\d+\.json$/.test(path)) {
        assert.ok(data.endsWith('\n'));
        const parsed: unknown = JSON.parse(data);
        reply(parseAgentRpcFrame(parsed), emit);
      }
    },
  };
  return { sandboxes, commands, uploads, emit };
}
const frameEvent = (frame: AgentRpcFrame): Event => ({
  type: 'output',
  stream: 'stdout',
  data: JSON.stringify(frame) + '\n',
});
const peer = (send: (frame: AgentRpcFrame) => Promise<void>) =>
  new AgentRpcPeer({ send, handle: async () => 'callback value' });

test('sandbox transport handles nested callbacks, confirms exit, and cleans the private mailbox', async () => {
  let runId = 0;
  const f = fixture((frame, emit) => {
    if (frame.type === 'request') {
      runId = frame.id;
      emit(frameEvent({ version: 1, type: 'request', id: 1, method: 'getState', params: null }));
    } else {
      assert.equal(frame.ok && frame.value, 'callback value');
      emit(frameEvent({ version: 1, type: 'reply', id: runId, ok: true, value: { done: true } }));
      emit({ type: 'exit', exit_code: 0 });
    }
  });
  let authorizationChecks = 0;
  const result = await executeGuest({
    ...f,
    sandboxId: 'sbx-test',
    bundle: 'guest code',
    createPeer: peer,
    run: (p) => p.request('run'),
    authorize: async () => {
      authorizationChecks++;
    },
  });
  assert.deepEqual(result, { done: true });
  assert.equal(authorizationChecks, 2);
  assert.ok(f.commands.some((command) => command.includes('install -d -m 700')));
  assert.ok(f.commands.some((command) => command.includes('env -i HOME=/root')));
  assert.match(f.commands.at(-1)!, /^if test -f/);
  assert.match(f.uploads[0].path, /^\/opt\/render-bot-agent-bundles\/[a-f0-9]{64}\.mjs$/);
  assert.deepEqual(
    f.uploads.slice(1).map((upload) =>
      upload.path
        .split('/')
        .at(-1)
        ?.replace(/[a-f0-9-]{36}-/, ''),
    ),
    ['in-1.json', 'in-2.json'],
  );
});

test('a reply followed by a nonzero exit is not confirmed success', async () => {
  const f = fixture((frame, emit) => {
    if (frame.type !== 'request') throw new Error('request expected');
    emit(frameEvent({ version: 1, type: 'reply', id: frame.id, ok: true, value: 'completed' }));
    emit({ type: 'exit', exit_code: 1 });
  });
  await assert.rejects(
    executeGuest({
      ...f,
      sandboxId: 'sbx-test',
      bundle: 'code',
      createPeer: peer,
      run: (p) => p.request('run'),
      authorize: async () => {},
    }),
    /without confirmation; work was not retried/,
  );
  assert.equal(f.commands.filter((c) => c.startsWith('timeout -k 5 1180')).length, 2);
});

test('exit without a run reply and truncated output fail promptly', async () => {
  for (const truncated of [false, true]) {
    const f = fixture((_frame, emit) => {
      if (truncated) emit({ type: 'output', stream: 'stdout', data: '{"version":' });
      emit({ type: 'exit', exit_code: 0 });
    });
    await assert.rejects(
      executeGuest({
        ...f,
        sandboxId: 'sbx-test',
        bundle: 'code',
        createPeer: peer,
        run: (p) => p.request('run'),
        authorize: async () => {},
      }),
      /before replying|without confirmation/,
    );
  }
});

test('revoked execution aborts and checks process identity before attempting cleanup', async () => {
  const f = fixture(() => {});
  let checks = 0;
  await assert.rejects(
    executeGuest({
      ...f,
      sandboxId: 'sbx-test',
      bundle: 'code',
      createPeer: peer,
      run: (p) => p.request('run'),
      authorize: async () => {
        if (++checks === 3) throw new Error('Task authorization revoked');
      },
    }),
    /Task authorization revoked/,
  );
  assert.equal(checks, 3);
  assert.ok(f.uploads.some((upload) => /\/cancel-[a-f0-9-]{36}$/.test(upload.path)));
  assert.doesNotMatch(f.commands.at(-1)!, /kill -TERM/);
  assert.doesNotMatch(f.commands.at(-1)!, /pkill/);
});

test('SDK failures are sanitized without retrying dispatch', async () => {
  let calls = 0;
  const sandboxes: StreamClient = {
    exec: async () => {
      calls++;
      throw new Error('secret-sdk-token');
    },
    upload: async () => {},
  };
  await assert.rejects(
    executeGuest({
      sandboxes,
      sandboxId: 'sbx-test',
      bundle: 'code',
      createPeer: peer,
      run: (p) => p.request('run'),
      authorize: async () => {},
    }),
    (error) => error instanceof Error && !error.message.includes('secret-sdk-token'),
  );
  assert.equal(calls, 1);
});

test('warm sandbox reuses its verified immutable bundle while each task has a fresh mailbox', async () => {
  const f = fixture((frame, emit) => {
    if (frame.type !== 'request') throw new Error('request expected');
    emit(frameEvent({ version: 1, type: 'reply', id: frame.id, ok: true, value: 'done' }));
    emit({ type: 'exit', exit_code: 0 });
  });
  for (let i = 0; i < 2; i++)
    assert.equal(
      await executeGuest({
        ...f,
        sandboxId: 'sbx-test',
        bundle: 'same guest code',
        createPeer: peer,
        run: (p) => p.request('run'),
        authorize: async () => {},
      }),
      'done',
    );
  assert.equal(
    f.uploads.filter((upload) => upload.path.includes('/render-bot-agent-bundles/')).length,
    1,
  );
  const mailboxes = f.uploads
    .filter((upload) => /\/in-[a-f0-9-]{36}-1\.json$/.test(upload.path))
    .map((upload) => upload.path);
  assert.equal(new Set(mailboxes).size, 2);
  assert.equal(f.commands.filter((command) => command.includes('AGENT_BUNDLE_CACHED')).length, 1);
});

test('tampered cached bundle fails before execution and is never replaced or retried', async () => {
  let uploads = 0,
    executes = 0;
  const sandboxes: StreamClient = {
    upload: async () => {
      uploads++;
    },
    exec: async (_id, command) => {
      executes++;
      assert.match(command, /sha256sum/);
      assert.match(command, /test ! -L/);
      return (async function* () {
        yield { type: 'exit' as const, exit_code: 1 };
      })();
    },
  };
  await assert.rejects(
    executeGuest({
      sandboxes,
      sandboxId: 'sbx-test',
      bundle: 'expected',
      createPeer: peer,
      run: (p) => p.request('run'),
      authorize: async () => {},
    }),
    /without confirmation/,
  );
  assert.equal(uploads, 0);
  assert.equal(executes, 1);
});

test('ready control opens the stream before input without waiting for an SSE heartbeat', async () => {
  const f = fixture((frame, emit) => {
    if (frame.type !== 'request') throw new Error('request expected');
    emit(
      frameEvent({
        version: 1,
        type: 'reply',
        id: frame.id,
        ok: true,
        value: 'ready without heartbeat',
      }),
    );
    emit({ type: 'exit', exit_code: 0 });
  }, true);
  assert.equal(
    await executeGuest({
      ...f,
      sandboxId: 'sbx-test',
      bundle: 'guest',
      createPeer: peer,
      run: (p) => p.request('run'),
      authorize: async () => {},
    }),
    'ready without heartbeat',
  );
});

test('initial run failure after ready closes its channel without replay', async () => {
  const f = fixture(() => {}, true);
  await assert.rejects(
    executeGuest({
      ...f,
      sandboxId: 'sbx-test',
      bundle: 'guest',
      createPeer: peer,
      run: async () => {
        throw Error('bootstrap failed before input');
      },
      authorize: async () => {},
    }),
    /bootstrap failed before input/,
  );
  assert.equal(f.commands.filter((command) => command.startsWith('timeout')).length, 1);
  assert.equal(f.uploads.filter((upload) => upload.path.includes('/in-')).length, 0);
});

test('fresh SDK clients use the ready resident without preparation or premature input', async () => {
  const f = fixture((frame, emit) => {
    if (frame.type !== 'request') throw Error('Expected run');
    emit(frameEvent({ version: 1, type: 'reply', id: frame.id, ok: true, value: 'done' }));
    emit({ type: 'exit', exit_code: 0 });
  }, true);
  const stages: string[] = [];
  for (let i = 0; i < 2; i++)
    await executeGuest({
      sandboxes: { exec: f.sandboxes.exec, upload: f.sandboxes.upload },
      sandboxId: 'sbx-test',
      bundle: 'guest',
      createPeer: peer,
      run: (p) => p.request('run'),
      authorize: async () => {},
      onTiming: (timing) => {
        assert.ok(Number.isFinite(timing.elapsedMs));
        stages.push(timing.stage);
      },
    });
  assert.equal(
    f.commands.filter(
      (command) => command.includes('AGENT_BUNDLE_CACHED') || command.includes('nohup'),
    ).length,
    0,
  );
  assert.equal(f.uploads.filter((upload) => upload.path.includes('/in-')).length, 2);
  assert.ok(stages.indexOf('channel_ready') < stages.indexOf('initial_upload'));
});

test('unknown, truncated and unconfirmed not-ready probes never prepare or send work', async () => {
  for (const events of [
    [
      { type: 'output', stream: 'stdout', data: 'AGENT_CHANNEL_NOT_READY\n' },
      { type: 'exit', exit_code: 1 },
    ],
    [{ type: 'output', stream: 'stdout', data: 'AGENT_CHANNEL_NOT_READY\n' }],
    [
      { type: 'output', stream: 'stdout', data: 'AGENT_CHANNEL_NOT_READY' },
      { type: 'exit', exit_code: 0 },
    ],
    [
      { type: 'output', stream: 'stdout', data: 'unknown\n' },
      { type: 'exit', exit_code: 0 },
    ],
  ] satisfies Event[][]) {
    let calls = 0,
      uploads = 0,
      runs = 0;
    const sandboxes: StreamClient = {
      exec: async () => {
        calls++;
        return (async function* () {
          yield* events;
        })();
      },
      upload: async () => {
        uploads++;
      },
    };
    await assert.rejects(
      executeGuest({
        sandboxes,
        sandboxId: 'sbx-test',
        bundle: 'guest',
        createPeer: peer,
        run: async () => {
          runs++;
          return 'unexpected';
        },
        authorize: async () => {},
      }),
      /without confirmation/,
    );
    assert.equal(calls, 1);
    assert.equal(uploads, 0);
    assert.equal(runs, 0);
  }
});

test('confirmed unavailability permits only one preparation and never dispatches before readiness', async () => {
  const f = fixture(() => assert.fail('No run may be dispatched'));
  let probes = 0;
  let runs = 0;
  const sandboxes: StreamClient = {
    upload: f.sandboxes.upload,
    exec: async (id, command, owner, signal) => {
      if (!command.startsWith('timeout')) return f.sandboxes.exec(id, command, owner, signal);
      probes++;
      return (async function* () {
        yield {
          type: 'output' as const,
          stream: 'stdout' as const,
          data: 'AGENT_CHANNEL_NOT_READY\n',
        };
        yield { type: 'exit' as const, exit_code: 0 };
      })();
    },
  };
  await assert.rejects(
    executeGuest({
      sandboxes,
      sandboxId: 'sbx-test',
      bundle: 'guest',
      createPeer: peer,
      run: async () => {
        runs++;
        return 'unexpected';
      },
      authorize: async () => {},
    }),
    /without confirmation/,
  );
  assert.equal(probes, 2);
  assert.equal(runs, 0);
  assert.equal(f.commands.filter((command) => command.includes('nohup flock')).length, 1);
  assert.equal(f.uploads.filter((upload) => upload.path.includes('/in-')).length, 0);
});

test('authorization revoked after ready prevents the initial run upload', async () => {
  const f = fixture(() => assert.fail('No run may be dispatched'), true);
  let checks = 0;
  await assert.rejects(
    executeGuest({
      ...f,
      sandboxId: 'sbx-test',
      bundle: 'guest',
      createPeer: peer,
      run: (p) => p.request('run'),
      authorize: async () => {
        if (++checks === 2) throw Error('Authorization revoked before dispatch');
      },
    }),
    /Authorization revoked before dispatch/,
  );
  assert.equal(f.uploads.filter((upload) => upload.path.includes('/in-')).length, 0);
  assert.ok(f.uploads.some((upload) => upload.path.includes('/cancel-')));
});
