import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { createApp } from '../src/server.ts';
import { executeBotTask } from '../src/task-worker.ts';
import { relay, WorkerRelayError } from '../src/worker-relay.ts';
import { OperationFailure } from '../src/recovery/operation-failure.ts';
import {
  ModelRequestError,
  modelFailureMessage,
  type ModelFailureKind,
} from '../src/providers/model-failure.ts';

const suffix = 'Completed work was kept. No further tools were run.';
const genericModel =
  'The model request failed or its response could not be saved. No further tools were run. Send a new message to try again.';
const genericTool =
  'The last action stopped before its result could be confirmed. It was not repeated. Check the affected service before repeating that action.';
const secret = 'SECRET freeform worker error';

async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_model_failure_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const app = await createApp(
    {
      modelProvider: 'openai',
      model: 'fixture',
      agentConfigured: true,
      port: 0,
      seconds: 600,
      bridgeSecret: 'fixture-worker-secret',
      publicUrl: 'https://example.test',
    },
    {
      dispatch: async () => 'workflow',
      terminate: async () => assert.fail('Model failure must not allocate or terminate compute'),
    },
    store,
  );
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const env = {
    RELAY_URL: `http://127.0.0.1:${address.port}`,
    BRIDGE_SECRET: 'fixture-worker-secret',
  };
  t.after(async () => {
    try {
      await app.close();
    } finally {
      await store.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
  const bot = await store.createBot(
    { name: 'Model failure fixture', enabledTools: [] },
    randomUUID(),
  );
  const created = await app.lab.submit(bot.id, 'Continue from completed repository work');
  await app.lab.pump(bot.id);
  const task = await store.task(created.id);
  assert.ok(task.attemptId);
  const artifact = await store.saveArtifact({
    botId: bot.id,
    taskId: task.id,
    name: 'completed.txt',
    mime: 'text/plain',
    content: Buffer.from('previously completed work'),
  });
  const identity = { attemptId: task.attemptId, executionId: 'fixture-worker' };
  const begin = async (key = 'model:0') => {
    await app.lab.claimRun(task.id, {
      ...identity,
      modelConfiguration: { provider: 'openai', model: 'fixture', protocolVersion: 1 },
    });
    await app.lab.taskRecovery(task.id, {
      ...identity,
      phase: 'begin',
      key,
      input: { prompt: 'fixture' },
    });
  };
  const finish = (modelFailure: unknown, worker = identity) =>
    app.lab.finishRun(task.id, { ...worker, error: true, text: secret, modelFailure });
  const assertBlocked = async (expected: string | RegExp, pending = 'model:0') => {
    const saved = await store.task(task.id);
    assert.equal(saved.status, 'failed');
    if (typeof expected === 'string') assert.equal(saved.result, expected);
    else assert.match(saved.result ?? '', expected);
    assert.doesNotMatch(saved.result ?? '', /SECRET/);
    const workspace = await app.lab.state();
    assert.equal(
      workspace.bots.find((item) => item.id === bot.id)?.tasks.at(-1)?.recovery?.reason,
      saved.result,
    );
    assert.equal(saved.recovery?.pending, pending);
    assert.equal(saved.recovery?.status, 'blocked');
    assert.equal((await store.bot(bot.id)).paused, true);
    assert.equal(
      (await store.artifact(artifact.id, true)).content.toString(),
      'previously completed work',
    );
    await assert.rejects(
      app.lab.resumeTask(task.id, { revision: saved.recovery?.revision }),
      /uncertain/,
    );
  };
  return { app, store, task, identity, env, begin, finish, assertBlocked };
}

async function runWorkerFailure(t: TestContext, kind: ModelFailureKind, httpStatus?: number) {
  const f = await fixture(t);
  const finishes: Record<string, unknown>[] = [];
  let calls = 0;
  await assert.rejects(
    executeBotTask({
      taskId: f.task.id,
      attemptId: f.identity.attemptId,
      durable: true,
      modelIdentity: { provider: 'openai', model: 'fixture' },
      request: (op, input) => {
        if (op === 'finish' && input) finishes.push(input);
        return relay(`tasks/${f.task.id}`, op, input, undefined, { env: f.env });
      },
      modelRequest: async () => {
        calls++;
        throw new ModelRequestError(kind, { httpStatus });
      },
    }),
    (error: unknown) => error instanceof ModelRequestError && error.kind === kind,
  );
  assert.ok(calls >= 1 && calls <= 3);
  assert.equal(finishes.length, 1);
  assert.deepEqual(finishes[0]?.modelFailure, {
    kind,
    ...(httpStatus === undefined ? {} : { httpStatus }),
  });
  return f;
}

void test('worker HTTP failure metadata reaches the real finish endpoint with safe authorization and rate-limit messages', async (t) => {
  for (const status of [401, 429])
    await t.test(String(status), async (child) => {
      const f = await runWorkerFailure(child, 'http', status);
      await f.assertBlocked(status === 401 ? /authorization failed/i : /rate limited/i);
      assert.ok((await f.store.task(f.task.id)).result?.endsWith(suffix));
    });
});

void test('worker stream, token limit and callback failures retain their specific reason and blocked pending intent', async (t) => {
  for (const kind of ['stream', 'output_limit', 'callback', 'quota', 'configuration'] as const)
    await t.test(kind, async (child) => {
      const f = await runWorkerFailure(child, kind);
      await f.assertBlocked(`${modelFailureMessage(kind)} ${suffix}`);
    });
});

void test('malformed and foreign model failure metadata falls back to generic pending-model handling', async (t) => {
  for (const metadata of [
    null,
    { kind: 'unknown' },
    { kind: 'http', httpStatus: '401' },
    { kind: 'http', httpStatus: 700 },
    { kind: 'stream', cause: secret },
  ])
    await t.test(JSON.stringify(metadata), async (child) => {
      const f = await fixture(child);
      await f.begin();
      await f.finish(metadata);
      await f.assertBlocked(genericModel);
    });
});

void test('model failure metadata from a stale worker cannot finish the current execution', async (t) => {
  const f = await fixture(t);
  await f.begin();
  assert.deepEqual(
    await f.finish({ kind: 'stream' }, { ...f.identity, executionId: 'foreign-worker' }),
    { ignored: true },
  );
  assert.deepEqual(
    await f.finish({ kind: 'stream' }, { ...f.identity, attemptId: 'foreign-attempt' }),
    { ignored: true },
  );
  const saved = await f.store.task(f.task.id);
  assert.equal(saved.status, 'running');
  assert.equal(saved.recovery?.pending, 'model:0');
});

void test('model failure metadata cannot replace uncertainty about a pending tool', async (t) => {
  const f = await fixture(t);
  await f.begin('tool:0:0');
  await f.finish({ kind: 'stream' });
  await f.assertBlocked(genericTool, 'tool:0:0');
});

void test('an unreadable successful HTTP response reports the parsing failure, not HTTP 200 as a cause', async (t) => {
  const f = await fixture(t);
  await f.begin('tool:0:0');
  await f.app.lab.finishRun(f.task.id, {
    ...f.identity,
    error: true,
    text: secret,
    operationFailure: {
      key: 'tool:0:0',
      stage: 'execution',
      kind: 'invalid_response',
      httpStatus: 200,
    },
  });
  await f.assertBlocked(/server response could not be read/, 'tool:0:0');
  assert.doesNotMatch((await f.store.task(f.task.id)).result ?? '', /HTTP 200/);
});

void test('tool HTTP failure reaches chat and workspace with the saved action name and safe diagnostics', async (t) => {
  const f = await fixture(t);
  let tools = 0;
  await assert.rejects(
    executeBotTask({
      taskId: f.task.id,
      attemptId: f.identity.attemptId,
      durable: true,
      modelIdentity: { provider: 'openai', model: 'fixture' },
      request: (op, input) => {
        if (op === 'tool') {
          tools++;
          throw new WorkerRelayError('http', 400, secret);
        }
        return relay(`tasks/${f.task.id}`, op, input, undefined, { env: f.env });
      },
      modelRequest: async () => ({
        content: [
          {
            type: 'tool_use',
            name: 'manage_secret',
            id: 'secret-disconnect',
            input: { id: 'a'.repeat(40), action: 'disconnect' },
          },
        ],
        stop_reason: 'tool_use',
      }),
    }),
    OperationFailure,
  );
  assert.equal(tools, 1);
  await f.assertBlocked(
    /Disconnecting the saved secret stopped: the server returned HTTP 400/,
    'tool:0:0',
  );
  const task = await f.store.task(f.task.id);
  assert.match(task.result ?? '', /Secrets panel/);
  assert.doesNotMatch(task.result ?? '', /aaaa|SECRET|outcome is uncertain/);
  const workspace = await f.app.lab.state();
  assert.equal(
    workspace.bots.find((bot) => bot.id === f.task.botId)?.tasks.at(-1)?.recovery?.reason,
    task.result,
  );
});

void test('a confirmed tool rejection is journaled and the model can correct it without replay', async (t) => {
  const f = await fixture(t);
  let tools = 0;
  let models = 0;
  const result = await executeBotTask({
    taskId: f.task.id,
    attemptId: f.identity.attemptId,
    durable: true,
    modelIdentity: { provider: 'openai', model: 'fixture' },
    request: (op, input) => {
      if (op === 'tool') {
        tools++;
        return relay(`tasks/${f.task.id}`, op, input, undefined, {
          env: f.env,
          request: async () =>
            Response.json({
              isError: true,
              error: 'request_not_secret',
              message: 'This is a saved form, not a connected secret. No changes were made.',
            }),
        });
      }
      return relay(`tasks/${f.task.id}`, op, input, undefined, { env: f.env });
    },
    modelRequest: async (messages) => {
      if (models++ === 0)
        return {
          content: [
            {
              type: 'tool_use',
              name: 'manage_secret',
              id: 'secret-disconnect',
              input: { id: 'a'.repeat(40), action: 'disconnect' },
            },
          ],
          stop_reason: 'tool_use',
        };
      const results = messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content : [],
      );
      assert.ok(results.some((block) => block.type === 'tool_result' && block.is_error === true));
      return {
        content: [
          {
            type: 'text',
            text: 'The old form has no connected secret. I can open a new key-entry form.',
          },
        ],
        stop_reason: 'end_turn',
      };
    },
  });
  assert.ok(result.text?.includes('key-entry form'));
  assert.equal(tools, 1);
  const task = await f.store.task(f.task.id);
  assert.equal(task.status, 'completed');
  assert.equal(task.recovery?.pending, null);
  assert.equal((await f.store.bot(f.task.botId)).paused, false);
});

void test('malformed or foreign operation diagnostics cannot invent a cause or disclose raw errors', async (t) => {
  for (const operationFailure of [
    { key: 'tool:9:0', stage: 'receipt', kind: 'http', httpStatus: 403 },
    { key: 'tool:0:0', stage: 'receipt', kind: 'http', httpStatus: '400' },
    { key: 'tool:0:0', stage: 'receipt', kind: 'http', httpStatus: 400, message: secret },
    { key: 'tool:0:0', stage: 'execution', kind: { toString: null, valueOf: null } },
  ])
    await t.test(JSON.stringify(operationFailure), async (child) => {
      const f = await fixture(child);
      await f.begin('tool:0:0');
      await f.app.lab.finishRun(f.task.id, {
        ...f.identity,
        error: true,
        text: secret,
        operationFailure,
      });
      await f.assertBlocked(genericTool, 'tool:0:0');
    });
});
