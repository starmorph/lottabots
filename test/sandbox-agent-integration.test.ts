import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile, utimes, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamClient } from '../src/sandbox-agent/stream-client.ts';
import type {
  AgentOptions,
  AgentState,
  Checkpoint,
  Recovery,
  TranscriptMessage,
} from '../shared/contracts/model.ts';
import { executeSandboxAgent, prepareSandboxAgent } from '../src/sandbox-agent/runner.ts';
import { ModelRequestError } from '../src/providers/model-failure.ts';
import { createModelClient } from '../src/providers/model.ts';
import { availableTools } from '../src/agent/tools.ts';
import { record } from '../shared/contracts/validation.ts';
import { encodeRecoveryPayload } from '../shared/contracts/recovery-payload.ts';

/** Run the real generated guest in a clean child process. Only SDK filesystem
 * and process operations are emulated; no shell command from a test is executed.
 */
async function localSandbox(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agent-sandbox-integration-'));
  const children: ChildProcess[] = [];
  const bridges: ChildProcess[] = [];
  const uploads: string[] = [];
  let initialFrame = '';

  const commands: string[] = [];
  const guestMethods: string[] = [];
  let residentDirectory = '';
  let currentDirectory = '';
  let dropCancellation = false;
  let dropModelCallback = false;
  const mapped = (path: string) => {
    if (!/^\/opt\/render-bot-agent-(?:resident-[a-f0-9]{64}|bundles)(?:\/[a-z0-9.-]+)*$/.test(path))
      throw new Error('Unexpected sandbox fixture path');
    return join(root, path.slice('/opt/'.length));
  };
  const pidFile = async () => Number(await readFile(join(residentDirectory, 'pid'), 'utf8'));
  t.after(async () => {
    for (const child of [...children, ...bridges]) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolve) => child.once('close', () => resolve()));
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  const empty = async function* () {
    yield { type: 'exit' as const, exit_code: 0 };
  };
  const sandboxes: StreamClient = {
    async upload(id, path, data) {
      assert.equal(id, 'sbx-local-agent');
      if (typeof data !== 'string') throw new Error('String upload required');
      uploads.push(path);
      if (dropModelCallback && path.includes('/in-')) {
        const frame = record(JSON.parse(data) as unknown);
        if (
          frame.type === 'request' &&
          frame.method === 'operation' &&
          record(frame.params).model !== undefined
        )
          throw Error('Simulated lost prefetched model callback');
      }
      if (/in-[a-f0-9-]{36}-1\.json$/.test(path)) initialFrame = data;
      if (dropCancellation && path.includes('/cancel-'))
        throw Error('Simulated lost cancel upload');
      await writeFile(mapped(path), data, { mode: 0o600 });
    },
    async exec(id, command, _ownerId, signal) {
      assert.equal(id, 'sbx-local-agent');
      commands.push(command);
      const resident = /\/opt\/render-bot-agent-resident-[a-f0-9]{64}/.exec(command);
      if (!resident) throw new Error('Unexpected sandbox fixture command');
      residentDirectory = mapped(resident[0]);
      const cachedPath = /\/opt\/render-bot-agent-bundles\/([a-f0-9]{64})\.mjs/.exec(command);
      if (command.includes('AGENT_BUNDLE_CACHED')) {
        await mkdir(residentDirectory, { mode: 0o700, recursive: true });
        await mkdir(join(residentDirectory, 'runs'), { mode: 0o700, recursive: true });
        await mkdir(join(root, 'render-bot-agent-bundles'), { mode: 0o700, recursive: true });
        if (!cachedPath) throw new Error('Bundle cache path required');
        let cached = false;
        try {
          const content = await readFile(mapped(cachedPath[0]));
          assert.equal(createHash('sha256').update(content).digest('hex'), cachedPath[1]);
          cached = true;
        } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT')
            throw error;
        }
        return (async function* () {
          yield {
            type: 'output' as const,
            stream: 'stdout' as const,
            data: cached ? 'AGENT_BUNDLE_CACHED\n' : 'AGENT_BUNDLE_MISSING\n',
          };
          yield { type: 'exit' as const, exit_code: 0 };
        })();
      }
      if (command.includes('nohup flock')) {
        if (!cachedPath) throw new Error('Bundle launch path required');
        const existing = children.find(
          (child) => child.exitCode === null && child.signalCode === null,
        );
        if (!existing) {
          await rm(join(residentDirectory, 'ready'), { force: true });
          const child = spawn(
            process.execPath,
            [mapped(cachedPath[0]), '--resident', residentDirectory],
            { env: {}, stdio: ['ignore', 'pipe', 'pipe'] },
          );
          children.push(child);
          for (let attempt = 0; ; attempt++) {
            try {
              await readFile(join(residentDirectory, 'ready'));
              break;
            } catch {
              if (attempt > 100) throw Error('Resident did not start');
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          }
        }
        const boot = await readFile(join(residentDirectory, 'ready'), 'utf8');
        return (async function* () {
          yield { type: 'output' as const, stream: 'stdout' as const, data: boot };
          yield { type: 'exit' as const, exit_code: 0 };
        })();
      }
      const invocation = /\/runs\/([a-f0-9-]{36})/.exec(command)?.[1];
      if (!invocation) throw new Error('Invocation required');
      const directory = join(residentDirectory, 'runs', invocation);
      currentDirectory = directory;
      if (command.startsWith('if test -f')) {
        try {
          await readFile(join(directory, 'done'));
          await rm(join(directory, 'output'), { force: true });
        } catch {}
        return empty();
      }
      assert.match(command, /^timeout -k 5 1180/);
      if (!children.some((child) => child.exitCode === null && child.signalCode === null))
        return (async function* () {
          yield {
            type: 'output' as const,
            stream: 'stdout' as const,
            data: 'AGENT_CHANNEL_NOT_READY\n',
          };
          yield { type: 'exit' as const, exit_code: 0 };
        })();
      await mkdir(directory, { mode: 0o700 });
      const boot = await readFile(join(residentDirectory, 'ready'), 'utf8');
      await writeFile(join(directory, 'boot'), boot);
      await writeFile(join(directory, 'output'), '');
      await writeFile(join(residentDirectory, `lease-${invocation}`), '1');
      await writeFile(join(residentDirectory, `ready-${invocation}`), '');
      if (!cachedPath) throw Error('Tail bundle required');
      const bridge = spawn(
        process.execPath,
        [mapped(cachedPath[0]), '--tail', directory, String(await pidFile())],
        { env: {}, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      bridges.push(bridge);
      const queued: Array<
        | { type: 'output'; stream: 'stdout' | 'stderr'; data: string }
        | { type: 'exit'; exit_code: number }
      > = [{ type: 'output', stream: 'stdout', data: `AGENT_CHANNEL_READY ${boot}\n` }];
      let wake: (() => void) | undefined,
        ended = false,
        frameBuffer = '';
      bridge.stdout.setEncoding('utf8');
      bridge.stdout.on('data', (data: string) => {
        frameBuffer += data;
        let newline: number;
        while ((newline = frameBuffer.indexOf('\n')) >= 0) {
          const frame = record(JSON.parse(frameBuffer.slice(0, newline)) as unknown);
          frameBuffer = frameBuffer.slice(newline + 1);
          if (frame.type === 'request' && typeof frame.method === 'string')
            guestMethods.push(frame.method);
        }
        queued.push({ type: 'output', stream: 'stdout', data });
        wake?.();
      });
      bridge.once('close', (code) => {
        ended = true;
        queued.push({ type: 'exit', exit_code: code ?? 137 });
        wake?.();
      });
      signal?.addEventListener('abort', () => bridge.kill('SIGKILL'), { once: true });
      return (async function* () {
        for (;;) {
          const event = queued.shift();
          if (event) {
            yield event;
            continue;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      })();
    },
  };
  return {
    sandboxes,
    children,
    uploads,
    pidFile,
    guestMethods,
    commands,
    loseModelCallback: () => {
      dropModelCallback = true;
    },
    loseCancellation: () => {
      dropCancellation = true;
    },
    expireLease: async () => {
      const old = new Date(Date.now() - 20_000);
      await utimes(
        join(residentDirectory, `lease-${currentDirectory.split('/').at(-1)}`),
        old,
        old,
      );
    },
    channelFiles: () => readdir(currentDirectory),
    restartWithStaleDispatch: async () => {
      const oldBoot = await readFile(join(residentDirectory, 'ready'), 'utf8');
      const child = children.at(-1)!;
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
      const id = randomUUID(),
        directory = join(residentDirectory, 'runs', id);
      await mkdir(directory, { mode: 0o700 });
      await writeFile(join(directory, 'boot'), oldBoot);
      await writeFile(join(directory, 'output'), '');
      await writeFile(join(residentDirectory, `lease-${id}`), '1');
      await writeFile(join(residentDirectory, `in-${id}-1.json`), initialFrame);
      await writeFile(join(residentDirectory, `ready-${id}`), '');
      const replacement = { exec: sandboxes.exec, upload: sandboxes.upload };
      await prepareSandboxAgent({ sandboxes: replacement, sandboxId: 'sbx-local-agent' });
      for (let attempt = 0; ; attempt++) {
        try {
          assert.equal(await readFile(join(directory, 'done'), 'utf8'), '1');
          assert.ok(!(await readdir(directory)).includes('output'));
          break;
        } catch {
          assert.ok(attempt < 100, 'stale invocation was not rejected and cleaned up');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      assert.notEqual(await readFile(join(residentDirectory, 'ready'), 'utf8'), oldBoot);
      return replacement;
    },
  };
}

const state: AgentState = {
  mode: 'agent',
  epoch: 1,
  taskId: 'task-local-agent',
  prompt: 'Complete the requested task',
  enabledTools: ['skills_run'],
  workspace: { ready: true, stopped: false, sandboxId: 'sbx-local-agent' },
  desktop: null,
  task: {
    id: 'task-local-agent',
    modelConfiguration: { protocolVersion: 1, provider: 'anthropic', model: 'claude-sonnet-4-6' },
  },
};
const usage = {
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  known: true,
  inputTokens: 3,
  outputTokens: 2,
  totalTokens: 5,
};
function recoveryFixture() {
  const checkpoints: Checkpoint[] = [];
  const begins: string[] = [];
  const completes: string[] = [];
  const recovery: Recovery = {
    deliveryVersion: 2,
    load: async () => null,
    checkpoint: async (value) => {
      checkpoints.push(structuredClone(value));
    },
    run: async <T>(key: string, _input: unknown, fn: () => Promise<T>): Promise<T> => {
      begins.push(key);
      const value = await fn();
      completes.push(key);
      return value;
    },
  };
  return { recovery, checkpoints, begins, completes };
}
const options = (changes: Partial<AgentOptions> = {}): AgentOptions => ({
  getState: async () => state,
  action: async () => assert.fail('Desktop action was not requested'),
  tool: async () => assert.fail('Backend tool was not requested'),
  startComputer: async () => assert.fail('Desktop startup was not requested'),
  event: async () => {},
  modelRequest: async () => ({
    content: [{ type: 'text', text: 'Complete' }],
    stop_reason: 'end_turn',
  }),
  ...changes,
});

// These use local child processes and synthetic models, never cloud Sandboxes.
test('real sandbox guest completes streamed chat with durable nested callbacks in another process', async (t) => {
  const sandbox = await localSandbox(t);
  const recovery = recoveryFixture();
  const events: { kind: string; text: string; metadata?: Record<string, unknown> }[] = [];
  let guestPid = 0;
  const result = await executeSandboxAgent({
    sandboxes: sandbox.sandboxes,
    sandboxId: 'sbx-local-agent',
    options: options({
      recovery: recovery.recovery,
      event: async (kind, text, metadata) => {
        events.push({ kind, text, metadata });
      },
      modelRequest: async (_messages, _state, callbacks) => {
        guestPid = await sandbox.pidFile();
        assert.equal(
          sandbox.guestMethods.filter((method) => method === 'state').length,
          0,
          'checkpoint already supplies the current pre-model state',
        );
        await callbacks?.onTextDelta?.('Hello ');
        await callbacks?.onTextDelta?.('from the sandbox');
        await callbacks?.onUsage?.(usage);
        return {
          content: [{ type: 'text', text: 'Hello from the sandbox' }],
          stop_reason: 'end_turn',
        };
      },
    }),
  });
  assert.equal(result, 'Hello from the sandbox');
  assert.notEqual(guestPid, process.pid);
  assert.equal(guestPid, sandbox.children[0].pid);
  assert.equal(sandbox.children.length, 1);
  assert.equal(sandbox.children[0].exitCode, null);
  assert.equal(
    sandbox.guestMethods.filter((method) => method === 'state').length,
    1,
    'checkpoint state is consumed once; post-model state is fresh',
  );
  assert.equal(sandbox.guestMethods.filter((method) => method === 'recoverModelV1').length, 1);
  assert.equal(sandbox.guestMethods.filter((method) => method === 'model').length, 0);
  assert.deepEqual(recovery.begins, ['model:0']);
  assert.deepEqual(recovery.completes, ['model:0']);
  assert.deepEqual(
    recovery.checkpoints.map((c) => [c.turn, c.attachmentsLoaded]),
    [[0, true]],
  );
  assert.ok(
    events.some(
      (e) =>
        e.kind === 'reply' &&
        e.text.length > 0 &&
        'Hello from the sandbox'.startsWith(e.text) &&
        e.metadata?.state === 'streaming',
    ),
  );
  assert.ok(
    events.some(
      (e) =>
        e.kind === 'reply' &&
        e.text === 'Hello from the sandbox' &&
        e.metadata?.state === 'complete',
    ),
  );
  assert.deepEqual(
    events.filter((e) => e.kind === 'usage').map((e) => e.metadata?.usage),
    [usage],
  );
});

test('real guest preserves command result references through the next model turn and checkpoint', async (t) => {
  const sandbox = await localSandbox(t);
  const recovery = recoveryFixture();
  const modelInputs: TranscriptMessage[][] = [];
  let executions = 0;
  const outputReference = {
    taskId: 'task-local-agent',
    resultId: 'result-1',
    digest: 'a'.repeat(64),
    captureComplete: true,
  };
  const result = await executeSandboxAgent({
    sandboxes: sandbox.sandboxes,
    sandboxId: 'sbx-local-agent',
    options: options({
      recovery: recovery.recovery,
      skillOperation: async (input) => {
        assert.equal(input.name, 'run_command');
        assert.equal(input.callId, 'command-1');
        executions++;
        return { stdout: 'bounded preview', stderr: '', exitCode: 0, outputReference };
      },
      modelRequest: async (messages) => {
        modelInputs.push(structuredClone(messages));
        return modelInputs.length === 1
          ? {
              content: [
                {
                  type: 'tool_use',
                  id: 'command-1',
                  name: 'run_command',
                  input: { command: 'printf result' },
                },
              ],
              stop_reason: 'tool_use',
            }
          : {
              content: [{ type: 'text', text: 'Command completed; output retained.' }],
              stop_reason: 'end_turn',
            };
      },
    }),
  });
  assert.equal(result, 'Command completed; output retained.');
  assert.equal(executions, 1);
  assert.deepEqual(recovery.begins, ['model:0', 'tool:0:0', 'model:1']);
  assert.deepEqual(recovery.completes, recovery.begins);
  const serialized = JSON.stringify(modelInputs[1]);
  assert.match(serialized, /bounded preview/);
  assert.match(serialized, /outputReference/);
  assert.match(serialized, /result-1/);
  assert.match(JSON.stringify(recovery.checkpoints.at(-1)), /result-1/);
});

test('real guest retries a transient model error with separate usage and no duplicate tools', async (t) => {
  const sandbox = await localSandbox(t);
  const recovery = recoveryFixture();
  const attempts: unknown[] = [];
  let requests = 0;
  const result = await executeSandboxAgent({
    sandboxes: sandbox.sandboxes,
    sandboxId: 'sbx-local-agent',
    options: options({
      recovery: recovery.recovery,
      event: async (kind, _text, metadata) => {
        if (kind === 'usage') attempts.push(metadata?.modelAttempt);
      },
      modelRequest: async (_messages, _state, callbacks) => {
        requests++;
        await callbacks?.onUsage?.(usage);
        if (requests === 1) throw new ModelRequestError('http', { httpStatus: 503 });
        return {
          content: [{ type: 'text', text: 'Recovered generation' }],
          stop_reason: 'end_turn',
        };
      },
    }),
  });
  assert.equal(result, 'Recovered generation');
  assert.equal(requests, 2);
  assert.deepEqual(attempts, [0, 1]);
  assert.deepEqual(recovery.begins, ['model:0']);
  assert.deepEqual(recovery.completes, ['model:0']);
  assert.equal(sandbox.children.length, 1);
  assert.equal(sandbox.guestMethods.filter((method) => method === 'recoverModelV1').length, 1);
  assert.equal(sandbox.guestMethods.filter((method) => method === 'model').length, 1);
});

test('real guest crash after a command never reruns it or starts a replacement process', async (t) => {
  const sandbox = await localSandbox(t);
  const recovery = recoveryFixture();
  let executions = 0;
  let requests = 0;
  await assert.rejects(
    executeSandboxAgent({
      sandboxes: sandbox.sandboxes,
      sandboxId: 'sbx-local-agent',
      options: options({
        recovery: recovery.recovery,
        skillOperation: async () => {
          executions++;
          const child = sandbox.children[0];
          const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
          child.kill('SIGKILL');
          await exited;
          return { stdout: 'effect happened', exitCode: 0 };
        },
        modelRequest: async () => {
          requests++;
          return {
            content: [
              {
                type: 'tool_use',
                id: 'command-1',
                name: 'run_command',
                input: { command: 'one external effect' },
              },
            ],
            stop_reason: 'tool_use',
          };
        },
      }),
    }),
    /without confirmation|before replying/,
  );
  assert.equal(executions, 1);
  assert.equal(requests, 1);
  assert.equal(sandbox.children.length, 1);
  assert.deepEqual(recovery.completes, ['model:0']);
});

test('real OpenAI adapter replay survives guest command turn with timestamp and encrypted reasoning intact', async (t) => {
  const sandbox = await localSandbox(t);
  const recovery = recoveryFixture();
  const requestBodies: Record<string, unknown>[] = [];
  const modelInputs: TranscriptMessage[][] = [];
  const returnedTimestamps: Date[] = [];
  let executions = 0;
  const stateWithOpenAI: AgentState = {
    ...state,
    task: {
      id: 'task-local-agent',
      modelConfiguration: { protocolVersion: 1, provider: 'openai', model: 'gpt-6.1-sol' },
    },
  };
  const model = createModelClient({
    env: {
      MODEL_PROVIDER: 'openai',
      MODEL_AUTH_MODE: 'workload-identity',
      RENDER: 'true',
      OPENAI_IDENTITY_PROVIDER_ID: 'fixture',
      OPENAI_SERVICE_ACCOUNT_ID: 'fixture',
      OPENAI_IDENTITY_TOKEN_FILE: '/fixture',
    },
    credentials: {
      getHeaders: async () => ({ Authorization: 'Bearer synthetic-test-only' }),
      invalidate() {},
    },
    fetch: async (_url, init) => {
      const decoded: unknown = JSON.parse(String(init?.body));
      requestBodies.push(record(decoded));
      const output =
        requestBodies.length === 1
          ? [
              {
                type: 'reasoning',
                id: 'rs_guest_fixture',
                summary: [],
                encrypted_content: 'opaque-signed-reasoning-123',
              },
              {
                type: 'function_call',
                id: 'fc_guest_fixture',
                call_id: 'command-replay',
                name: 'run_command',
                arguments: JSON.stringify({ command: 'printf retained' }),
                status: 'completed',
              },
            ]
          : [
              {
                type: 'message',
                id: 'msg_guest_fixture',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'REPLAY_OK', annotations: [] }],
              },
            ];
      const event = {
        type: 'response.completed',
        response: {
          id: `resp_guest_${requestBodies.length}`,
          model: 'gpt-6.1-sol',
          status: 'completed',
          output,
          usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
        },
      };
      return new Response(`data: ${JSON.stringify(event)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const result = await executeSandboxAgent({
    sandboxes: sandbox.sandboxes,
    sandboxId: 'sbx-local-agent',
    options: options({
      recovery: recovery.recovery,
      getState: async () => stateWithOpenAI,
      skillOperation: async (input) => {
        assert.equal(input.callId, 'command-replay');
        executions++;
        return {
          stdout: 'retained command output',
          exitCode: 0,
          outputReference: {
            taskId: 'task-local-agent',
            resultId: 'durable-replay-result',
            digest: 'b'.repeat(64),
          },
        };
      },
      modelRequest: async (messages, current, callbacks) => {
        modelInputs.push(structuredClone(messages));
        const answer = await model({
          messages,
          system: 'Complete the requested task.',
          tools: availableTools(current),
          ...callbacks,
        });
        const date = answer.modelMessages?.[0]?.createdAt;
        assert.ok(
          date instanceof Date,
          'actual SDK output must exercise the live Date representation',
        );
        returnedTimestamps.push(date);
        return answer;
      },
    }),
  });
  assert.equal(result, 'REPLAY_OK');
  assert.equal(executions, 1);
  assert.equal(requestBodies.length, 2);
  assert.equal(sandbox.children.length, 1);
  const replay = modelInputs[1].flatMap((message) => message.modelMessages ?? []);
  assert.ok(
    replay[0]?.createdAt instanceof Date,
    'host next-model input restores the wire timestamp',
  );
  assert.equal(replay[0].createdAt.toISOString(), returnedTimestamps[0].toISOString());
  assert.match(JSON.stringify(requestBodies[1].input), /opaque-signed-reasoning-123/);
  assert.match(JSON.stringify(requestBodies[1].input), /function_call_output/);
  assert.match(JSON.stringify(requestBodies[1].input), /durable-replay-result/);
  const checkpoint = recovery.checkpoints.at(-1)!;
  const bytes = encodeRecoveryPayload({ phase: 'checkpoint', revision: 2, checkpoint });
  assert.match(bytes, /opaque-signed-reasoning-123/);
  assert.ok(bytes.includes(returnedTimestamps[0].toISOString()));
  assert.deepEqual(recovery.completes, ['model:0', 'tool:0:0', 'model:1']);
});

test('bootstrapped state is not reused for effects after current authorization changes', async (t) => {
  const sandbox = await localSandbox(t);
  const recovery = recoveryFixture();
  let revoked = false;
  let stateReads = 0;
  let modelCalls = 0;
  let effects = 0;
  const result = await executeSandboxAgent({
    sandboxes: sandbox.sandboxes,
    sandboxId: 'sbx-local-agent',
    options: options({
      recovery: recovery.recovery,
      getState: async () => {
        stateReads++;
        return revoked ? { ...state, stopped: true, mode: 'human', epoch: 2 } : state;
      },
      modelRequest: async () => {
        modelCalls++;
        revoked = true;
        return {
          content: [
            {
              type: 'tool_use',
              id: 'never-run',
              name: 'run_command',
              input: { command: 'must not execute' },
            },
          ],
          stop_reason: 'tool_use',
        };
      },
      skillOperation: async () => {
        effects++;
        return {};
      },
    }),
  });
  assert.equal(typeof result, 'string');
  assert.match(String(result), /Paused for your control/);
  assert.equal(modelCalls, 1);
  assert.equal(effects, 0);
  assert.ok(stateReads >= 4, 'initial bootstrap must not replace command-time state reads');
  assert.equal(sandbox.children.length, 1);
});

test('model authorization is checked again after the checkpoint state snapshot', async (t) => {
  const sandbox = await localSandbox(t);
  let checkpointSaved = false;
  let checkpointStateReturned = false;
  let modelCalls = 0;
  const recovery: Recovery = {
    deliveryVersion: 2,
    load: async () => null,
    checkpoint: async () => {
      checkpointSaved = true;
    },
    run: async <T>(_key: string, _input: unknown, fn: () => Promise<T>) => fn(),
  };
  await assert.rejects(
    executeSandboxAgent({
      sandboxes: sandbox.sandboxes,
      sandboxId: 'sbx-local-agent',
      options: options({
        recovery,
        getState: async () => {
          if (checkpointSaved && !checkpointStateReturned) {
            checkpointStateReturned = true;
            return state;
          }
          return checkpointStateReturned
            ? { ...state, stopped: true, mode: 'human', epoch: 2 }
            : state;
        },
        modelRequest: async () => {
          modelCalls++;
          return {
            content: [{ type: 'text', text: 'must not generate' }],
            stop_reason: 'end_turn',
          };
        },
      }),
    }),
    /Agent authorization changed/,
  );
  assert.equal(checkpointStateReturned, true);
  assert.equal(modelCalls, 0);
  assert.equal(sandbox.guestMethods.filter((method) => method === 'state').length, 0);
});

test('prewarmed resident PID is reused for independent tasks with fresh peers and no setup roundtrip', async (t) => {
  const sandbox = await localSandbox(t);
  await prepareSandboxAgent({ sandboxes: sandbox.sandboxes, sandboxId: 'sbx-local-agent' });
  const pid = await sandbox.pidFile();
  const initialCommands = sandbox.commands.length;
  for (const prompt of ['first private task', 'second unrelated task']) {
    let calls = 0;
    await executeSandboxAgent({
      sandboxes: { exec: sandbox.sandboxes.exec, upload: sandbox.sandboxes.upload },
      sandboxId: 'sbx-local-agent',
      options: options({
        getState: async () => ({ ...state, prompt }),
        modelRequest: async (messages) => {
          calls++;
          assert.ok(JSON.stringify(messages).includes(prompt));
          assert.ok(
            !JSON.stringify(messages).includes(
              prompt === 'first private task' ? 'second unrelated task' : 'first private task',
            ),
          );
          return { content: [{ type: 'text', text: 'Completed' }], stop_reason: 'end_turn' };
        },
      }),
    });
    assert.equal(calls, 1);
    assert.equal(await sandbox.pidFile(), pid);
  }
  assert.equal(sandbox.children.length, 1);
  assert.equal(
    sandbox.commands.slice(initialCommands).filter((command) => command.startsWith('timeout'))
      .length,
    2,
  );
  assert.equal(
    sandbox.commands
      .slice(initialCommands)
      .filter((command) => command.includes('AGENT_BUNDLE_CACHED') || command.includes('nohup'))
      .length,
    0,
  );
});

test('lost cancellation expires only the orphan invocation and the resident safely serves the next task', async (t) => {
  const sandbox = await localSandbox(t);
  sandbox.loseCancellation();
  let stopped = false,
    entered: (() => void) | undefined;
  let release:
    | ((value: { content: Array<{ type: 'text'; text: string }>; stop_reason: 'end_turn' }) => void)
    | undefined;
  const modelEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let firstModelCalls = 0;
  const first = executeSandboxAgent({
    sandboxes: sandbox.sandboxes,
    sandboxId: 'sbx-local-agent',
    options: options({
      getState: async () => ({ ...state, stopped, prompt: 'orphan private prompt' }),
      modelRequest: async () => {
        firstModelCalls++;
        entered?.();
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    }),
  });
  await modelEntered;
  const pid = await sandbox.pidFile();
  stopped = true;
  await assert.rejects(first, /authorization changed/);
  await sandbox.expireLease();
  for (let attempt = 0; ; attempt++) {
    const files = await sandbox.channelFiles();
    if (files.includes('done') && !files.includes('output')) break;
    assert.ok(attempt < 100, 'orphan channel was not retired');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await executeSandboxAgent({
    sandboxes: sandbox.sandboxes,
    sandboxId: 'sbx-local-agent',
    options: options({
      getState: async () => ({ ...state, prompt: 'new independent prompt' }),
      modelRequest: async (messages) => {
        assert.ok(!JSON.stringify(messages).includes('orphan private prompt'));
        return { content: [{ type: 'text', text: 'Fresh task' }], stop_reason: 'end_turn' };
      },
    }),
  });
  release?.({ content: [{ type: 'text', text: 'Late old result' }], stop_reason: 'end_turn' });
  assert.equal(firstModelCalls, 1);
  assert.equal(await sandbox.pidFile(), pid);
  assert.equal(sandbox.children.length, 1);
});

test('a replacement resident rejects an unclaimed dispatch from its previous boot', async (t) => {
  const sandbox = await localSandbox(t);
  await executeSandboxAgent({
    sandboxes: sandbox.sandboxes,
    sandboxId: 'sbx-local-agent',
    options: options(),
  });
  const previousPid = await sandbox.pidFile();
  const replacement = await sandbox.restartWithStaleDispatch();
  assert.notEqual(await sandbox.pidFile(), previousPid);
  let models = 0;
  await executeSandboxAgent({
    sandboxes: replacement,
    sandboxId: 'sbx-local-agent',
    options: options({
      modelRequest: async () => {
        models++;
        return { content: [{ type: 'text', text: 'New authorized run' }], stop_reason: 'end_turn' };
      },
    }),
  });
  assert.equal(models, 1);
  assert.equal(sandbox.children.length, 2);
});

test('lost prefetched model callback never regenerates or executes returned tools', async (t) => {
  const sandbox = await localSandbox(t);
  sandbox.loseModelCallback();
  const recovery = recoveryFixture();
  let requests = 0,
    tools = 0;
  await assert.rejects(
    executeSandboxAgent({
      sandboxes: sandbox.sandboxes,
      sandboxId: 'sbx-local-agent',
      options: options({
        recovery: recovery.recovery,
        modelRequest: async () => {
          requests++;
          return {
            content: [
              {
                type: 'tool_use',
                id: 'command-lost',
                name: 'run_command',
                input: { command: 'printf secret' },
              },
            ],
            stop_reason: 'tool_use',
          };
        },
        skillOperation: async () => {
          tools++;
          return {};
        },
      }),
    }),
    /without confirmation|bridge closed|not retried/i,
  );
  assert.equal(requests, 1);
  assert.equal(tools, 0);
  assert.deepEqual(recovery.begins, ['model:0']);
  assert.deepEqual(recovery.completes, []);
});

test('prefetched first attempt retains the three-attempt limit and exact usage identities', async (t) => {
  const sandbox = await localSandbox(t);
  const recovery = recoveryFixture();
  const attempts: unknown[] = [];
  let requests = 0;
  await assert.rejects(
    executeSandboxAgent({
      sandboxes: sandbox.sandboxes,
      sandboxId: 'sbx-local-agent',
      options: options({
        recovery: recovery.recovery,
        event: async (kind, _text, metadata) => {
          if (kind === 'usage') attempts.push(metadata?.modelAttempt);
        },
        modelRequest: async (_messages, _state, callbacks) => {
          requests++;
          await callbacks?.onUsage?.(usage);
          throw new ModelRequestError('transport');
        },
      }),
    }),
    ModelRequestError,
  );
  assert.equal(requests, 3);
  assert.deepEqual(attempts, [0, 1, 2]);
  assert.equal(sandbox.guestMethods.filter((method) => method === 'recoverModelV1').length, 1);
  assert.equal(sandbox.guestMethods.filter((method) => method === 'model').length, 2);
  assert.deepEqual(recovery.completes, []);
});
