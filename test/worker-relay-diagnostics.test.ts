import test from 'node:test';
import assert from 'node:assert/strict';
import { relay } from '../src/worker-relay.ts';

const taskId = '11a5d808-fb25-405d-986d-6fbcde201ca5';
const env = { RELAY_URL: 'https://example.test', BRIDGE_SECRET: 'PRIVATE_CREDENTIAL' };

void test('a rejected result callback records correlation metadata without command output or response body', async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  const payload = { stdout: 'PRIVATE_COMMAND_OUTPUT' };
  await assert.rejects(
    relay(`tasks/${taskId}`, 'skill-result-v1', payload, undefined, {
      env,
      request: async () =>
        new Response('PRIVATE_UPSTREAM_ERROR', {
          status: 403,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            server: 'cloudflare',
            'rndr-id': '8db3a41f-e2ff-4991',
            'cf-ray': 'a594aa17292f3cf8-CDG',
            'set-cookie': 'PRIVATE_COOKIE',
          },
        }),
    }),
    /HTTP 403/,
  );
  assert.equal(log.mock.callCount(), 1);
  const logged = log.mock.calls[0]?.arguments;
  assert.ok(logged);
  assert.equal(logged[0], '[worker-callback-failure]');
  assert.deepEqual(JSON.parse(String(logged[1])), {
    kind: 'http',
    httpStatus: 403,
    taskId,
    operation: 'skill-result-v1',
    requestBytes: Buffer.byteLength(JSON.stringify(payload)),
    responseFormat: 'html',
    server: 'cloudflare',
    renderRequestId: '8db3a41f-e2ff-4991',
    cloudflareRay: 'a594aa17292f3cf8-CDG',
  });
  assert.doesNotMatch(JSON.stringify(logged), /PRIVATE/);
});

void test('callback diagnostics discard arbitrary header values and paths', async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  await assert.rejects(
    relay('PRIVATE_PATH', '?token=PRIVATE_QUERY', {}, undefined, {
      env,
      request: async () =>
        Response.json(
          { error: 'PRIVATE_RESPONSE' },
          {
            status: 403,
            headers: {
              server: 'PRIVATE_SERVER',
              'rndr-id': 'PRIVATE_ID',
              'cf-ray': 'PRIVATE_RAY',
            },
          },
        ),
    }),
  );
  assert.equal(log.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(log.mock.calls[0]?.arguments), /PRIVATE/);
});

void test('invalid JSON success responses retain their HTTP correlation metadata', async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  await assert.rejects(
    relay(`tasks/${taskId}`, 'context', {}, undefined, {
      env,
      request: async () => new Response('PRIVATE_BROKEN_BODY', { status: 200 }),
    }),
    /invalid_response/,
  );
  assert.equal(log.mock.callCount(), 1);
  assert.match(String(log.mock.calls[0]?.arguments[1]), /"kind":"invalid_response"/);
  assert.doesNotMatch(JSON.stringify(log.mock.calls[0]?.arguments), /PRIVATE/);
});

void test('successful callbacks do not emit failure diagnostics', async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  await relay(`tasks/${taskId}`, 'skill-result-v1', {}, undefined, {
    env,
    request: async () => Response.json({ ok: true }),
  });
  assert.equal(log.mock.callCount(), 0);
});
