import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import { TenantTransactions } from '../src/tenancy/transactions.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { createServer } from 'node:http';
import pg from 'pg';
import { PDFDocument } from 'pdf-lib';
import { Store } from '../src/store.ts';
import { createApp } from '../src/server.ts';
import { listen } from '../src/hosted.ts';
import { createGateway } from '../src/hosted/gateway.ts';
import { pdfPages } from '../src/media/pdf.ts';
import { assertModelMediaBudget, validateUploadMedia } from '../src/media.ts';
import { verifiedClientAddress } from '../src/identity/client-address.ts';

async function storeFixture(t: TestContext, beforeClose = async () => {}) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_audit_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  t.after(async () => {
    await beforeClose();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return store;
}
function compressedPdf(expandedBytes: number) {
  const compressed = deflateSync(
    Buffer.concat([Buffer.from('5 0 << /Foo /Bar >>'), Buffer.alloc(expandedBytes, 32)]),
  );
  return Buffer.concat([
    Buffer.from(
      '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>\nendobj\n4 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ' +
        compressed.length +
        ' >>\nstream\n',
    ),
    compressed,
    Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R /Size 6 >>\n%%EOF\n'),
  ]);
}
test('PDF expansion bombs fail at uploads and model accounting without blocking the host', async () => {
  const bomb = compressedPdf(16_000_000);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  try {
    await assert.rejects(validateUploadMedia('bomb.pdf', 'application/pdf', bomb));
    await assert.rejects(
      assertModelMediaBudget([
        {
          role: 'user',
          content: [
            {
              type: 'document',
              source: {
                type: 'base64',
                media_type: 'application/pdf',
                data: bomb.toString('base64'),
              },
            },
          ],
        },
      ]),
    );
    assert.ok(ticks > 0, 'parser work must yield the host event loop');
    const valid = await PDFDocument.create();
    valid.addPage();
    assert.equal(await pdfPages(await valid.save()), 1, 'failed workers release their slots');
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => pdfPages(bomb)));
    assert.ok(
      results.some(
        (result) =>
          result.status === 'rejected' &&
          result.reason instanceof Error &&
          result.reason.message.includes('busy'),
      ),
    );
  } finally {
    clearInterval(timer);
  }
});
test('gateway password limits isolate clients and reject forged internal address headers', async (t) => {
  let cleanup = async () => {};
  const store = await storeFixture(t, () => cleanup()),
    secret = 'private-gateway-secret';
  const app = await createApp(
    {
      port: 0,
      seconds: 300,
      publicUrl: 'https://bots.example',
      appUrl: 'https://bots.example',
      hosted: true,
      password: 'correct-password',
      bridgeSecret: 'b'.repeat(40),
      gatewayClientSecret: secret,
      executionEnabled: false,
      agentConfigured: false,
    },
    {
      dispatch: async () => {
        throw new Error('disabled');
      },
      terminate: async () => {},
    },
    store,
  );
  const runtimePort = await listen(app.server, 0);
  const gateway = createGateway({
    ready: () => true,
    runtimePort: () => runtimePort,
    frontendPort: () => 0,
    clientSecret: secret,
    trustedProxyHops: 1,
  });
  const port = await listen(gateway, 0);
  cleanup = async () => {
    gateway.closeAllConnections();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    await app.close();
  };
  const login = (password: string, forwarded: string, extra: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: {
        Origin: 'https://bots.example',
        'Content-Type': 'application/json',
        'X-Forwarded-For': forwarded,
        ...extra,
      },
      body: JSON.stringify({ password }),
    });
  for (let i = 0; i < 10; i++) assert.equal((await login('wrong', '203.0.113.10')).status, 401);
  assert.equal(
    (
      await login('wrong', '198.51.100.99, 203.0.113.10', {
        'x-render-bots-client-address': '198.51.100.20',
        'x-render-bots-client-signature': 'forged',
      })
    ).status,
    429,
  );
  assert.equal((await login('correct-password', '198.51.100.20')).status, 200);
  assert.equal((await login('wrong', '198.51.100.20')).status, 401);
});
test('direct HTTP requests cannot supply their own trusted client identity', async (t) => {
  const server = createServer((req, res) => res.end(verifiedClientAddress(req, 'secret')));
  const port = await listen(server, 0);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const response = await fetch(`http://127.0.0.1:${port}`, {
    headers: {
      'x-forwarded-for': '198.51.100.20',
      'x-render-bots-client-address': '198.51.100.20',
      'x-render-bots-client-signature': 'fake',
    },
  });
  assert.equal(await response.text(), '127.0.0.1');
});
test('recent task reads limit history in SQL and preserve chronological ordering', async (t) => {
  const store = await storeFixture(t);
  for (let i = 0; i < 105; i++) {
    const task = await store.createTask('scout', `task ${i}`);
    await store.saveTask({ ...task, status: 'completed', createdAt: 1000 });
  }
  await store.query('UPDATE tasks SET created_at=$1', [1000]);
  const recent = await store.recentTasks('scout');
  assert.equal(recent.length, 100);
  assert.equal(recent[0].prompt, 'task 5');
  assert.equal(recent.at(-1)?.prompt, 'task 104');
  await assert.rejects(store.recentTasks('scout', 101));
});

test('pooled transactions keep workspace scope local and do not block other workspaces', async (t) => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL required');
  const pool = new TenantTransactions(
    { connectionString: process.env.TEST_DATABASE_URL },
    () => true,
    (error) => {
      throw error;
    },
  );
  t.after(() => pool.close());
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const first = pool.run('alice', async () => {
    entered.resolve();
    await release.promise;
    return (await pool.query<{ id: string }>("SELECT current_setting('app.workspace_id') AS id"))
      .rows[0].id;
  });
  await entered.promise;
  let sameWorkspaceStarted = false;
  const next = pool.run('alice', async () => {
    sameWorkspaceStarted = true;
  });
  try {
    const other = await Promise.race([
      pool.run(
        'bob',
        async () =>
          (await pool.query<{ id: string }>("SELECT current_setting('app.workspace_id') AS id"))
            .rows[0].id,
      ),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Unrelated workspace was blocked')), 3000);
        timer.unref();
      }),
    ]);
    assert.equal(other, 'bob');
    assert.equal(sameWorkspaceStarted, false);
  } finally {
    release.resolve();
  }
  assert.equal(await first, 'alice');
  await next;
  await assert.rejects(
    pool.run('alice', async () => {
      await pool.query('SELECT 1/0');
    }),
  );
  await pool.run(null, async () => {
    assert.equal(
      (await pool.query<{ id: string }>("SELECT current_setting('app.workspace_id') AS id")).rows[0]
        .id,
      '',
    );
    await assert.rejects(
      pool.run('bob', async () => {}),
      /Cross-workspace/,
    );
  });
});
