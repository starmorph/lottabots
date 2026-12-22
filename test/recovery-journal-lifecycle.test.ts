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
import { RECOVERY_PREFIX } from '../src/recovery/service.ts';
import type { RecoveryReceipt } from '../src/recovery/protocol.ts';

void test('restricted PostgreSQL journal carries initial history through command completion, next model and final checkpoint despite edge content blocking', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const suffix = randomUUID().replaceAll('-', '');
  const schema = `test_journal_lifecycle_${suffix}`;
  const role = `journal_lifecycle_${suffix}`;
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
    { name: 'Private journal fixture', enabledTools: ['skills_run'] },
    randomUUID(),
  );
  const marker = 'EDGE_BLOCKS_SOURCE_CODE_IN_REQUESTS';
  const created = await runtime.submit(bot.id, `Inspect this earlier output: ${marker}`);
  await runtime.pump(bot.id);
  const task = await store.task(created.id);
  assert.ok(task.attemptId);
  let executions = 0,
    modelCalls = 0;
  const callbacks: { op: string; input: Record<string, unknown>; bytes: number }[] = [];
  const privatePayloads: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    assert.ok(typeof url === 'string' && typeof init?.body === 'string');
    const op = new URL(url).pathname.split('/').at(-1);
    assert.ok(op);
    const input = record(JSON.parse(init.body));
    callbacks.push({ op, input, bytes: Buffer.byteLength(init.body) });
    if (init.body.includes(marker)) return new Response('<html>Forbidden</html>', { status: 403 });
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
        case 'skill-start':
          return runtime.skillStart(task.id, input);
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
    return Response.json(await next());
  };
  let outputReference: Record<string, unknown> = {};
  const model = createModelClient({
    env: {
      MODEL_PROVIDER: 'openai',
      OPENAI_IDENTITY_PROVIDER_ID: 'fixture',
      OPENAI_SERVICE_ACCOUNT_ID: 'fixture',
      OPENAI_IDENTITY_TOKEN_FILE: '/fixture',
    },
    credentials: { getHeaders: async () => ({ Authorization: 'Bearer fixture' }), invalidate() {} },
    fetch: async () => {
      const output =
        modelCalls === 1
          ? [
              {
                type: 'function_call',
                id: 'fc_fixture',
                call_id: 'command-once',
                name: 'run_command',
                arguments: JSON.stringify({ command: `printf ${marker}` }),
                status: 'completed',
              },
            ]
          : modelCalls === 2
            ? [
                {
                  type: 'function_call',
                  id: 'fc_read',
                  call_id: 'read-saved-page',
                  name: 'read_command_output',
                  arguments: JSON.stringify({
                    taskId: outputReference.taskId,
                    resultId: outputReference.resultId,
                    stream: 'stdout',
                    offset: 2000,
                    limit: 12000,
                  }),
                  status: 'completed',
                },
              ]
            : [
                {
                  type: 'message',
                  id: 'msg_fixture',
                  role: 'assistant',
                  status: 'completed',
                  content: [
                    { type: 'output_text', text: 'Inspection completed.', annotations: [] },
                  ],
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
    journalWriter: async (reservation, payload) => {
      privatePayloads.push(record(payload));
      return persistRecoveryPayload(reservation, payload, options);
    },
    resultWriter: {
      preflight: (reservation) => probeResult(reservation, options),
      save: (reservation, result) => persistResult(reservation, result, options),
    },
    skillExecutor: async ({ payload }) => {
      assert.equal(payload.operation.args.command, `printf ${marker}`);
      executions++;
      return { stdout: marker.repeat(400), stderr: '', exitCode: 0 };
    },
    modelRequest: async (messages, _state, callbacks) => {
      modelCalls++;
      assert.ok(JSON.stringify(messages).includes(marker));
      if (modelCalls === 2) {
        const block = messages.at(-1)?.content.find((item) => item.type === 'tool_result');
        assert.ok(block?.type === 'tool_result' && Array.isArray(block.content));
        const text = block.content.find((item) => item.type === 'text');
        assert.ok(text?.type === 'text');
        const preview = record(JSON.parse(text.text));
        outputReference = record(preview.outputReference);
        assert.equal(preview.stdoutPreviewTruncated, true);
        assert.equal(preview.stdoutChars, marker.length * 400);
        assert.equal(JSON.stringify(messages).includes(marker.repeat(300)), false);
      }
      if (modelCalls === 3) assert.ok(JSON.stringify(messages).includes(marker.repeat(300)));
      const result = await model({
        messages,
        system: 'Inspect the repository.',
        tools: [],
        ...callbacks,
      });
      // Exercise actual SDK replay metadata, including its Date timestamps.
      assert.ok(result.modelMessages?.some((message) => message.createdAt instanceof Date));
      return result;
    },
  });
  assert.equal(outcome.text, 'Inspection completed.');
  assert.equal(executions, 1);
  assert.equal(callbacks.filter(({ op }) => op === 'skill-start-v2').length, 1);
  assert.equal(callbacks.filter(({ op }) => op === 'skill-start').length, 0);
  assert.equal(modelCalls, 3);
  assert.equal((await store.task(task.id)).status, 'completed');
  const toolReceipt = await store.receipt<RecoveryReceipt>(task.id, RECOVERY_PREFIX + 'tool:0:0');
  assert.equal(toolReceipt?.status, 'completed');
  assert.equal(record(toolReceipt?.result).stdoutPreviewTruncated, true);
  const pageReceipt = await store.receipt<RecoveryReceipt>(task.id, RECOVERY_PREFIX + 'tool:1:0');
  assert.ok(JSON.stringify(pageReceipt?.result).includes(marker.repeat(300)));
  const checkpoints = privatePayloads.filter((payload) => payload.phase === 'checkpoint');
  assert.ok(checkpoints.length >= 3);
  assert.ok(checkpoints.some((payload) => JSON.stringify(payload).includes(marker.repeat(300))));
  assert.ok(
    privatePayloads.some(
      (payload) =>
        payload.phase === 'begin' &&
        payload.key === 'model:2' &&
        JSON.stringify(payload).includes(marker.repeat(300)),
    ),
  );
  assert.ok(
    callbacks
      .filter(({ op }) => op.startsWith('recovery'))
      .every(({ input, bytes }) => !JSON.stringify(input).includes(marker) && bytes < 1500),
  );
  const rows = await store.query<{ total: number; applied: number }>(
    'SELECT count(*)::integer AS total,count(applied_at)::integer AS applied FROM recovery_payloads WHERE task_id=$1',
    [task.id],
  );
  assert.ok(rows[0].total > 0);
  assert.equal(rows[0].applied, rows[0].total);
});
