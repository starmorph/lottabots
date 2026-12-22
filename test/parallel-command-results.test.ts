import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { executeBotTask } from '../src/task-worker.ts';
import { createModelClient } from '../src/providers/model.ts';
import { relay } from '../src/worker-relay.ts';
import { provisionResultWriter } from '../src/results/schema.ts';
import { provisionRecoveryPayloadWriter } from '../src/results/journal-schema.ts';
import { persistResult, probeResult } from '../src/results/writer.ts';
import { persistRecoveryPayload } from '../src/results/journal-writer.ts';
import { record } from '../shared/contracts/validation.ts';

void test('a model turn with two parallel run_command calls completes without rejected worker callbacks', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const suffix = randomUUID().replaceAll('-', '');
  const schema = `test_parallel_commands_${suffix}`;
  const role = `parallel_commands_${suffix}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  await admin.query(`SET search_path=${schema},pg_catalog`);
  const password = randomBytes(24).toString('hex');
  const [command] = (
    await admin.query<{ sql: string }>(
      "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT', $1::text,$2::text) AS sql",
      [role, password],
    )
  ).rows;
  await admin.query(command.sql);
  let lab: Lab | undefined;
  t.after(async () => {
    try {
      await lab?.close();
    } finally {
      await store.close();
      try {
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.query(`DROP OWNED BY ${role}`);
        await admin.query(`DROP ROLE ${role}`);
      } finally {
        await admin.end();
      }
    }
  });
  await provisionResultWriter(admin, { schema, role });
  await provisionRecoveryPayloadWriter(admin, { schema, role });
  const writerUrl = new URL(url);
  writerUrl.username = role;
  writerUrl.password = password;
  const options = { databaseUrl: writerUrl.href, schema, wait: async () => {} };
  const runtime = await Lab.open(
    store,
    {
      modelProvider: 'openai',
      model: 'fixture',
      port: 0,
      bridgeSecret: 'fixture',
      agentConfigured: true,
      durableResultStorage: true,
      publicUrl: 'https://example.test',
      seconds: 900,
    },
    { dispatch: async () => 'workflow', terminate: async () => {} },
  );
  lab = runtime;
  const bot = await store.createBot(
    { name: 'Parallel command fixture', enabledTools: ['skills_run'] },
    randomUUID(),
  );
  const created = await runtime.submit(bot.id, 'Read the README and PLAN headings');
  await runtime.pump(bot.id);
  const task = await store.task(created.id);
  assert.ok(task.attemptId);
  const executed: string[] = [];
  const rejected: { op: string; error: string }[] = [];
  let modelCalls = 0;
  let outputReference: Record<string, unknown> = {};
  const fetch: typeof globalThis.fetch = async (url, init) => {
    assert.ok(typeof url === 'string' && typeof init?.body === 'string');
    const op = new URL(url).pathname.split('/').at(-1);
    assert.ok(op);
    const input = record(JSON.parse(init.body));
    const next = async (): Promise<unknown> => {
      switch (op) {
        case 'claim':
          return runtime.claimRun(task.id, input);
        case 'context':
          return runtime.taskContext(task.id, input);
        case 'event':
        case 'usage-v2':
          return runtime.taskEvent(task.id, input);
        case 'tool':
          return runtime.taskTool(task.id, input);
        case 'finish':
          return runtime.finishRun(task.id, input);
        case 'recovery':
          return runtime.taskRecovery(task.id, input);
        case 'recovery-v3':
          return runtime.taskRecoveryPayload(task.id, input);
        case 'skill-start-v2':
          return runtime.skillStartReference(task.id, input);
        case 'skill-input':
          return runtime.skillInput(task.id, input);
        case 'skill-result-v2':
          return runtime.skillResult(task.id, input);
        case 'workspace': {
          const result = await runtime.requestWorkspace(task.id, input);
          const session = runtime.desktop(bot.id);
          assert.ok(session);
          session.sandboxId = 'sandbox-fixture';
          session.workspaceReady = true;
          return result;
        }
        default:
          throw new Error(`Unexpected callback ${op}`);
      }
    };
    // Mirror the HTTP layer: any thrown error becomes a 400.
    try {
      return Response.json(await next());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rejected.push({ op, error: message });
      return Response.json({ error: message }, { status: 400 });
    }
  };
  const model = createModelClient({
    env: {
      MODEL_PROVIDER: 'openai',
      OPENAI_IDENTITY_PROVIDER_ID: 'fixture',
      OPENAI_SERVICE_ACCOUNT_ID: 'fixture',
      OPENAI_IDENTITY_TOKEN_FILE: '/fixture',
    },
    credentials: { getHeaders: async () => ({ Authorization: 'Bearer fixture' }), invalidate() {} },
    fetch: async () => {
      const call = (id: string, command: string) => ({
        type: 'function_call',
        id: `fc_${id}`,
        call_id: id,
        name: 'run_command',
        arguments: JSON.stringify({ command }),
        status: 'completed',
      });
      const read = {
        type: 'function_call',
        id: 'fc_read',
        call_id: 'read-saved-page',
        name: 'read_command_output',
        arguments: JSON.stringify({ ...outputReference, stream: 'stdout', offset: 0, limit: 4000 }),
        status: 'completed',
      };
      const output =
        modelCalls === 1
          ? [call('git-status', 'git status -sb')]
          : modelCalls === 2
            ? [call('read-docs', 'cat AGENTS.md README.md')]
            : modelCalls === 3
              ? [read]
              : modelCalls === 4
                ? [
                    call('readme-headings', "grep -n '^#' README.md"),
                    call('plan-headings', "grep -n '^#' PLAN.md"),
                  ]
                : [
              {
                type: 'message',
                id: 'msg_fixture',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'Headings read.', annotations: [] }],
              },
            ];
      return new Response(
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_fixture',
            model: 'gpt-6.1-sol',
            status: 'completed',
            output,
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });
  const outcome = await executeBotTask({
    taskId: task.id,
    attemptId: task.attemptId,
    durable: true,
    modelIdentity: { provider: 'openai', model: 'fixture' },
    wait: async () => {},
    request: (op, input) =>
      relay(`tasks/${task.id}`, op, input, undefined, {
        env: { RELAY_URL: 'https://example.test', BRIDGE_SECRET: 'fixture' },
        request: fetch,
      }),
    journalWriter: (reservation, payload) => persistRecoveryPayload(reservation, payload, options),
    resultWriter: {
      preflight: (reservation) => probeResult(reservation, options),
      save: (reservation, result) => persistResult(reservation, result, options),
    },
    skillExecutor: async ({ payload }) => {
      const command = String(payload.operation.args.command);
      executed.push(command);
      return { stdout: `${command}\n1:# Heading\n`, stderr: '', exitCode: 0 };
    },
    modelRequest: async (messages, _state, callbacks) => {
      modelCalls++;
      if (modelCalls === 3) {
        const block = messages.at(-1)?.content.find((item) => item.type === 'tool_result');
        assert.ok(block?.type === 'tool_result' && Array.isArray(block.content));
        const text = block.content.find((item) => item.type === 'text');
        assert.ok(text?.type === 'text');
        outputReference = record(record(JSON.parse(text.text)).outputReference);
      }
      return model({ messages, system: 'Read headings.', tools: [], ...callbacks });
    },
  }).catch((error: unknown) => ({ error }));
  assert.deepEqual(rejected, [], 'no worker callback was rejected');
  assert.equal(record(outcome).text, 'Headings read.');
  assert.equal(executed.length >= 3, true, `executed: ${JSON.stringify(executed)}`);
  assert.equal((await store.task(task.id)).status, 'completed');
});
