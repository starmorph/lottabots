import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { probeResult, resultDatabaseConfig, ResultStorageError } from '../src/results/writer.ts';

void test('remote result database URLs require explicit verified TLS before opening a socket', async (t) => {
  let connections = 0;
  t.mock.method(pg.Client.prototype, 'connect', async () => {
    connections++;
    throw new Error('Network must not be reached');
  });
  const reservation = { version: 1 as const, id: randomUUID(), token: 'a'.repeat(64) };
  for (const url of [
    'postgres://writer:private-password@db.example/app',
    ...['disable', 'require', 'no-verify', 'prefer', 'verify-ca'].map(
      (mode) => `postgres://writer:private-password@db.example/app?sslmode=${mode}`,
    ),
    'postgres://writer:private-password@db.example/app?sslmode=verify-full&sslmode=disable',
    'postgres://writer:private-password@127.0.0.1/app?host=db.example',
    'postgres://writer:private-password@db.example/app?sslmode=verify-full&ssl=no-verify',
    'https://writer:private-password@db.example/app?sslmode=verify-full',
    'not-a-url',
  ]) {
    await assert.rejects(probeResult(reservation, { databaseUrl: url }), (error) => {
      assert.ok(error instanceof ResultStorageError);
      assert.equal(error.retryable, false);
      assert.ok(!error.message.includes('private-password'));
      return true;
    });
  }
  assert.equal(connections, 0);
});

void test('remote verified TLS uses explicit certificate validation while loopback tests remain usable', () => {
  const remote = resultDatabaseConfig(
    'postgresql://writer:p%40ss@db.example:5433/app?sslmode=verify-full',
  );
  assert.deepEqual(remote, {
    host: 'db.example',
    port: 5433,
    user: 'writer',
    password: 'p@ss',
    database: 'app',
    ssl: { rejectUnauthorized: true },
  });
  for (const host of ['localhost', '127.0.0.1', '127.0.1.2', '[::1]'])
    assert.equal(resultDatabaseConfig(`postgres://writer:password@${host}/app`).ssl, false);
  assert.deepEqual(
    resultDatabaseConfig('postgres://writer:password@127.0.0.1/app?sslmode=verify-full').ssl,
    { rejectUnauthorized: true },
  );
});

void test('pool acquisition timeouts retry only the immutable database call three times', async (t) => {
  let queries = 0;
  const waits: number[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async () => {
    queries++;
    throw new Error('timeout exceeded when trying to connect');
  });
  await assert.rejects(
    probeResult(
      { version: 1, id: randomUUID(), token: 'b'.repeat(64) },
      {
        databaseUrl: 'postgres://writer:private-password@127.0.0.1/pool-timeout-fixture',
        wait: async (ms) => {
          waits.push(ms);
        },
      },
    ),
    (error) => {
      assert.ok(error instanceof ResultStorageError);
      assert.equal(error.retryable, true);
      assert.ok(!error.message.includes('private-password'));
      return true;
    },
  );
  assert.equal(queries, 3);
  assert.deepEqual(waits, [250, 500]);
});
