// Run with TEST_DATABASE_URL pointing at disposable local Postgres:
// node scripts/benchmark-idle.ts 24 96
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';
import { testTenancy } from '../test/helpers/model-database.ts';
import { provisionIdentity } from '../src/tenancy/admin.ts';
import { createApp } from '../src/server.ts';

const database = new URL(process.env.TEST_DATABASE_URL || 'about:blank');
if (
  !['postgres:', 'postgresql:'].includes(database.protocol) ||
  !['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname) ||
  database.search
)
  throw new Error('Use a local TEST_DATABASE_URL without overrides');

const sizes = process.argv.slice(2).map(Number);
for (const size of sizes.length ? sizes : [24, 96]) {
  assert.ok(Number.isInteger(size) && size >= 2 && size <= 1000);
  await test(`idle coordinator with ${size} workspaces`, async (t) => {
    const f = await testTenancy(t);
    for (let i = 2; i < size; i++)
      await provisionIdentity(f.adminUrl, {
        schema: f.schema,
        issuer: 'https://example.test',
        subject: 'idle-' + i,
      });
    const started = performance.now();
    const app = await createApp(
      {
        managedReadiness: true,
        multiUser: true,
        secureCookies: true,
        publicUrl: 'https://example.test',
        appUrl: 'https://example.test',
        bridgeSecret: 'b'.repeat(40),
        agentConfigured: true,
        port: 0,
        seconds: 600,
        oidc: {
          issuer: 'https://identity.example',
          clientId: 'bots',
          redirectUri: 'https://example.test/api/auth/callback',
        },
        slack: {
          appId: 'A123',
          teamId: 'T123',
          signingSecret: 'fixture',
          botUserId: 'U123',
          botToken: 'fixture',
        },
      },
      {
        dispatch: async () => {
          throw new Error('Unexpected dispatch');
        },
        terminate: async () => {},
      },
      f.tenancy,
    );
    try {
      await app.lab.reconcile();
      app.activate();
      const startupMs = Math.round(performance.now() - started);
      await wait(8000);
      assert.ok(app.isReady());
      const queries = t.mock.method(pg.Client.prototype, 'query');
      try {
        const start = performance.now();
        let commits = 0,
          peak = 0;
        for (let i = 0; i < 30; i++) {
          await wait(1000);
          const count = queries.mock.calls.filter((call) => call.arguments[0] === 'COMMIT').length;
          commits += count;
          peak = Math.max(peak, count);
          queries.mock.resetCalls();
        }
        const seconds = (performance.now() - start) / 1000;
        console.log(
          JSON.stringify({ size, startupMs, seconds, commits, peak, perSecond: commits / seconds }),
        );
        assert.ok(app.isReady());
        assert.ok(commits > 0, 'expected the fallback audit to run');
      } finally {
        queries.mock.restore();
      }
    } finally {
      await app.close();
    }
  });
}
