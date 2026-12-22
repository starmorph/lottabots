import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import { createApp } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { workerRouteFailure } from '../src/http/worker-failure-log.ts';

const SECRET_MARKER = 'BODY_MARKER_THAT_MUST_NOT_BE_LOGGED';

void test('a rejected worker callback logs its route, task and throw site without request content', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_worker_failure_log_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const secret = 'worker-failure-log-fixture-'.repeat(3);
  const app = await createApp(
    {
      agentConfigured: true,
      seconds: 900,
      port: 0,
      bridgeSecret: secret,
      publicUrl: 'https://example.test',
    },
    { dispatch: async () => 'workflow', terminate: async () => {} },
    store,
  );
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args);
  });
  t.after(async () => {
    try {
      await app.close();
    } finally {
      await store.close();
      try {
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await admin.end();
      }
    }
  });
  const bot = await store.createBot({ name: 'Failure log', enabledTools: ['skills_run'] }, randomUUID());
  const task = await app.lab.submit(bot.id, 'Run a command');
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const response = await fetch(
    `http://127.0.0.1:${address.port}/internal/tasks/${task.id}/skill-result-v2`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        'rndr-id': '584473e5-b13e-4896',
      },
      body: JSON.stringify({
        callId: SECRET_MARKER,
        resultId: randomUUID(),
        digest: 'not-a-digest',
      }),
    },
  );
  assert.equal(response.status, 400);
  const lines = warnings.filter(([tag]) => tag === '[worker-route-failure]');
  assert.equal(lines.length, 1);
  const logged = String(lines[0][1]);
  assert.equal(logged.includes(SECRET_MARKER), false);
  assert.equal(logged.includes(secret), false);
  const details = JSON.parse(logged) as Record<string, unknown>;
  assert.equal(details.operation, 'skill-result-v2');
  assert.equal(details.taskId, task.id);
  assert.equal(details.httpStatus, 400);
  assert.equal(details.renderRequestId, '584473e5-b13e-4896');
  assert.equal(details.message, 'Invalid saved result digest');
  assert.match(String(details.origin), /^src\/runtime\/skill-results\.ts:\d+( < src\/[^ ]+:\d+){0,4}$/);
});

void test('database errors log their code and routine, never their message or detail', () => {
  const error = Object.assign(new Error('invalid input syntax for type uuid: "leaked-value"'), {
    severity: 'ERROR',
    code: '22P02',
    routine: 'string_to_uuid',
    detail: 'Key (id)=(leaked-value) already exists.',
  });
  const details = workerRouteFailure({
    path: '/internal/tasks/f0e75355-9345-408e-b89a-848babbf6d18/skill-result-v2',
    error,
    httpStatus: 400,
  });
  assert.ok(details);
  assert.equal(JSON.stringify(details).includes('leaked-value'), false);
  assert.equal(details.code, '22P02');
  assert.equal(details.routine, 'string_to_uuid');
  assert.equal(details.message, undefined);
});

void test('application messages are bounded and redact credentials and URLs', () => {
  const token = 'sk' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const details = workerRouteFailure({
    path: '/internal/tasks/f0e75355-9345-408e-b89a-848babbf6d18/workspace',
    error: new Error(
      `Upstream rejected Bearer ${token} at https://api.example.test/v1/x?key=${token}\n${'x'.repeat(600)}`,
    ),
    httpStatus: 400,
  });
  assert.ok(details);
  const message = String(details.message);
  assert.equal(message.includes(token), false);
  assert.equal(message.includes('api.example.test'), false);
  assert.equal(message.includes('\n'), false);
  assert.ok(message.length <= 300);
});

void test('non-worker routes are not logged by the worker failure log', () => {
  assert.equal(
    workerRouteFailure({ path: '/api/bots', error: new Error('nope'), httpStatus: 400 }),
    undefined,
  );
});
