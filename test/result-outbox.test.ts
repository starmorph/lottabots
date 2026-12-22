import { uploadResultFileBundle } from '../src/results/file-objects.ts';
import { ArtifactStorageError } from '../src/storage/artifact-objects.ts';
import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import pg from 'pg';
import { createServer, createConnection, type Socket } from 'node:net';
import { once } from 'node:events';
import { Store } from '../src/store.ts';
import { createResultTables, provisionResultWriter } from '../src/results/schema.ts';
import {
  reserveResult,
  loadResult,
  markResultDelivered,
  pendingResults,
} from '../src/results/storage.ts';
import {
  probeResult,
  persistResult,
  ResultStorageError,
  storageErrorCode,
} from '../src/results/writer.ts';
import {
  encodeResult,
  RESULT_BYTES_LIMIT,
  type ResultIdentity,
} from '../shared/contracts/result-outbox.ts';

async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const suffix = randomUUID().replaceAll('-', '');
  const schema = `test_result_${suffix}`,
    role = `result_writer_${suffix}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  await admin.query(`SET search_path=${schema},pg_catalog`);
  await createResultTables(admin);
  const password = randomBytes(24).toString('hex');
  const [command] = (
    await admin.query<{ sql: string }>(
      "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT', $1::text,$2::text) AS sql",
      [role, password],
    )
  ).rows;
  await admin.query(command.sql);
  t.after(async () => {
    await store.close();
    try {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.query(`DROP OWNED BY ${role}`);
      await admin.query(`DROP ROLE ${role}`);
    } finally {
      await admin.end();
    }
  });
  await provisionResultWriter(admin, { schema, role });
  const writerUrl = new URL(url);
  writerUrl.username = role;
  writerUrl.password = password;
  const options = { databaseUrl: writerUrl.href, schema, wait: async () => {} };
  const identity: ResultIdentity = {
    taskId: randomUUID(),
    callId: 'test-call',
    attemptId: randomUUID(),
    executionId: randomUUID(),
    sessionId: randomUUID(),
    desktopEpoch: 3,
  };
  await store.query('INSERT INTO tasks(id,bot_id,created_at,json) VALUES($1,$2,0,$3)', [
    identity.taskId,
    'scout',
    {},
  ]);
  const reservation = await reserveResult(store, identity);
  return { store, admin, schema, role, options, identity, reservation };
}

void test('result capabilities permit only immutable bounded writes and keep private bytes out of metadata', async (t) => {
  const { store, options, reservation, identity } = await fixture(t);
  assert.equal(reservation.outputCaptureVersion, 1);
  await probeResult(reservation, options);
  assert.equal(await loadResult(store, reservation.id), null);
  assert.deepEqual(await pendingResults(store), []);
  const [{ token_hash }] = await store.query<{ token_hash: string }>(
    'SELECT token_hash FROM result_outbox WHERE id=$1',
    [reservation.id],
  );
  assert.equal(token_hash, createHash('sha256').update(reservation.token).digest('hex'));
  assert.notEqual(token_hash, reservation.token);
  for (const invalid of [
    { ...reservation, token: '0'.repeat(64) },
    { ...reservation, id: randomUUID() },
    { ...reservation, workspaceId: randomUUID() },
  ]) {
    await assert.rejects(
      probeResult(invalid, options),
      (error) => error instanceof ResultStorageError && error.reason === 'database_rejected:22023',
    );
    await assert.rejects(persistResult(invalid, { stdout: 'forged' }, options), ResultStorageError);
  }
  // Larger than Workflows' 4 MB task-return limit, but within the result store budget.
  const result = {
    stdout: 'private-output',
    outputs: [
      {
        name: 'large.txt',
        mime: 'text/plain',
        base64: Buffer.alloc(4_100_000, 'x').toString('base64'),
      },
    ],
  };
  assert.ok(Buffer.byteLength(encodeResult(result)) > 4_000_000);
  const [first, duplicate] = await Promise.all([
    persistResult(reservation, result, options),
    persistResult(reservation, result, options),
  ]);
  assert.deepEqual(duplicate, first);
  const readyAt = (await loadResult(store, reservation.id))?.readyAt;
  assert.ok(readyAt && readyAt > 0);
  assert.deepEqual(
    await persistResult(reservation, { outputs: result.outputs, stdout: result.stdout }, options),
    first,
  );
  await assert.rejects(
    persistResult(reservation, { stdout: 'changed' }, options),
    ResultStorageError,
  );
  const loaded = await loadResult(store, reservation.id);
  assert.deepEqual(loaded?.identity, identity);
  assert.deepEqual(loaded?.result, result);
  assert.equal(loaded?.digest, first.digest);
  assert.equal(loaded?.readyAt, readyAt);
  assert.deepEqual(await pendingResults(store), [first]);
  assert.ok(!JSON.stringify(await pendingResults(store)).includes('private-output'));
  await assert.rejects(
    store.transaction(async () => {
      await markResultDelivered(store, reservation.id);
      throw new Error('rollback');
    }),
    /rollback/,
  );
  assert.deepEqual(await pendingResults(store), [first]);
  await markResultDelivered(store, reservation.id);
  const marked = (await loadResult(store, reservation.id))?.deliveredAt;
  assert.equal(typeof marked, 'number');
  await markResultDelivered(store, reservation.id);
  assert.equal((await loadResult(store, reservation.id))?.deliveredAt, marked);
  assert.deepEqual(await pendingResults(store), []);
  await store.query('DELETE FROM tasks WHERE id=$1', [identity.taskId]);
  assert.equal(await loadResult(store, reservation.id), null);
});

void test('restricted result writer cannot read app data, reserve rows, overwrite results, or call ungranted functions', async (t) => {
  const { store, admin, schema, role, options, reservation } = await fixture(t);
  const writer = new pg.Client({ connectionString: options.databaseUrl });
  await writer.connect();
  t.after(() => writer.end());
  for (const statement of [
    `SELECT * FROM ${schema}.tasks`,
    `SELECT * FROM ${schema}.result_outbox`,
    `UPDATE ${schema}.result_outbox SET token_hash=repeat('0',64)`,
    `DELETE FROM ${schema}.result_outbox`,
    `INSERT INTO ${schema}.result_outbox(id) VALUES(gen_random_uuid())`,
    `CREATE TABLE ${schema}.writer_injection(value text)`,
  ])
    await assert.rejects(writer.query(statement), /permission denied/);
  await admin.query(
    `CREATE FUNCTION ${schema}.private_function() RETURNS integer LANGUAGE sql AS 'SELECT 1'; REVOKE ALL ON FUNCTION ${schema}.private_function() FROM PUBLIC;`,
  );
  await assert.rejects(writer.query(`SELECT ${schema}.private_function()`), /permission denied/);
  await assert.rejects(
    writer.query(`SELECT ${schema}.result_outbox_put($1,$2,NULL,$3)`, [
      reservation.id,
      reservation.token,
      JSON.stringify({ uncertain: true }),
    ]),
    /Invalid result fields/,
  );
  assert.equal(await loadResult(store, reservation.id), null);
  await admin.query(`GRANT SELECT ON ${schema}.tasks TO ${role}`);
  await assert.rejects(
    provisionResultWriter(admin, { schema, role }),
    /unrelated database privileges/,
  );
});

void test('payload validation and both client and SQL byte limits reject unsafe results before storage', async (t) => {
  const { store, options, reservation, schema } = await fixture(t);
  for (const invalid of [
    null,
    [],
    { uncertain: true },
    { callId: 'replace' },
    { exitCode: 0.5 },
    { files: [{ path: 'file', base64: 123 }] },
    { skills: [{ name: 'skill', files: { a: 42 } }] },
  ])
    await assert.rejects(persistResult(reservation, invalid, options), /Invalid result/);
  const oversized = { stdout: 'x'.repeat(RESULT_BYTES_LIMIT) };
  await assert.rejects(persistResult(reservation, oversized, options), /storage limit/);
  const writer = new pg.Client({ connectionString: options.databaseUrl });
  await writer.connect();
  try {
    await assert.rejects(
      writer.query(`SELECT ${schema}.result_outbox_put($1,$2,NULL,$3)`, [
        reservation.id,
        reservation.token,
        JSON.stringify(oversized),
      ]),
      /storage limit/,
    );
  } finally {
    await writer.end();
  }
  assert.equal(await loadResult(store, reservation.id), null);
});

for (const external of [false, true])
  void test(`lost PostgreSQL acknowledgement retries identical bytes without reupload (objects=${external})`, async (t) => {
    const externalFixtureResult = external ? await externalFixture(t) : undefined;
    const f = externalFixtureResult ?? (await fixture(t));
    const { store, options, reservation } = f;
    const upstreamUrl = new URL(options.databaseUrl);
    const sockets = new Set<Socket>();
    let connections = 0,
      dropped = false;
    const binds: string[] = [];
    const proxy = createServer((client) => {
      const number = ++connections;
      const upstream = createConnection({
        host: upstreamUrl.hostname,
        port: Number(upstreamUrl.port || 5432),
      });
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
      }
      let incoming: Buffer = Buffer.alloc(0),
        outgoing: Buffer = Buffer.alloc(0);
      let startup = true,
        withholding = false,
        writing = false;
      client.on('data', (chunk: Buffer) => {
        upstream.write(chunk);
        incoming = Buffer.concat([incoming, chunk]);
        if (startup) {
          if (incoming.length < 4 || incoming.length < incoming.readInt32BE(0)) return;
          incoming = incoming.subarray(incoming.readInt32BE(0));
          startup = false;
        }
        while (incoming.length >= 5) {
          const size = incoming.readInt32BE(1) + 1;
          if (incoming.length < size) break;
          const frame = incoming.subarray(0, size);
          incoming = incoming.subarray(size);
          // Only hashes of Bind frames are retained; frames contain private parameters.
          if (frame[0] === 80) writing = frame.toString().includes('_put(');
          if (frame[0] === 66 && writing)
            binds.push(createHash('sha256').update(frame).digest('hex'));
        }
      });
      upstream.on('data', (chunk: Buffer) => {
        outgoing = Buffer.concat([outgoing, chunk]);
        while (outgoing.length >= 5) {
          const size = outgoing.readInt32BE(1) + 1;
          if (outgoing.length < size) break;
          const frame = outgoing.subarray(0, size);
          outgoing = outgoing.subarray(size);
          if (number === 1 && writing && frame[0] === 68) withholding = true;
          if (withholding) {
            // ReadyForQuery follows the implicit COMMIT. Lose its acknowledgement only.
            if (frame[0] === 90) {
              dropped = true;
              client.destroy();
              upstream.end();
            }
          } else client.write(frame);
        }
      });
      client.on('end', () => upstream.end());
      upstream.on('end', () => client.end());
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        proxy.close((error) => (error ? reject(error) : resolve())),
      );
    });
    const address = proxy.address();
    assert.ok(address && typeof address !== 'string');
    const proxyUrl = new URL(options.databaseUrl);
    proxyUrl.hostname = '127.0.0.1';
    proxyUrl.port = String(address.port);
    proxyUrl.searchParams.delete('sslmode');
    const result = {
      stdout: 'confirmed once',
      files: [{ path: 'result.txt', base64: 'aGVsbG8=' }],
    };
    const reference = await persistResult(reservation, result, {
      ...options,
      databaseUrl: proxyUrl.href,
    });
    assert.equal(dropped, true);
    assert.equal(connections, 2);
    assert.equal(binds.length, 2);
    assert.equal(binds[0], binds[1]);
    if (externalFixtureResult) assert.equal(externalFixtureResult.writes(), 1);
    assert.deepEqual((await loadResult(store, reference.id))?.result, result);
    assert.deepEqual(await pendingResults(store), [reference]);
  });

void test('bounded pending scans advance past undeliverable rows and can wrap without losing results', async (t) => {
  const { store, options, identity, reservation } = await fixture(t);
  const references = [await persistResult(reservation, { stdout: 'first' }, options)];
  for (const callId of ['second', 'third']) {
    const next = await reserveResult(store, { ...identity, callId });
    references.push(await persistResult(next, { stdout: callId }, options));
  }
  references.sort((a, b) => a.id.localeCompare(b.id));
  let cursor: string | undefined;
  for (const expected of references) {
    const page = await pendingResults(store, 1, cursor);
    assert.deepEqual(page, [expected]);
    cursor = expected.id;
  }
  assert.deepEqual(await pendingResults(store, 1, cursor), []);
  assert.deepEqual(await pendingResults(store, 1), references.slice(0, 1));
  await assert.rejects(pendingResults(store, 101), /scan limit/);
  await assert.rejects(pendingResults(store, 0), /scan limit/);
});

void test('restricted writer preserves capture metadata inside immutable results and accepts legacy results', async (t) => {
  const { store, identity, reservation, options } = await fixture(t);
  const legacy = { stdout: 'legacy output', stderr: '', exitCode: 0 };
  await persistResult(reservation, legacy, options);
  assert.deepEqual((await loadResult(store, reservation.id))?.result, legacy);
  const next = await reserveResult(store, { ...identity, callId: 'capture-metadata' });
  const stdout = '🙂 output\n'.repeat(2_000),
    stderr = 'diagnostic é\n';
  const outputCapture = {
    complete: true,
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: Buffer.byteLength(stderr),
    capturedStdoutBytes: Buffer.byteLength(stdout),
    capturedStderrBytes: Buffer.byteLength(stderr),
    limitBytes: 1_000_000,
  };
  const payload = { stdout, stderr, exitCode: 1, outputCapture };
  const reference = await persistResult(next, payload, options);
  assert.deepEqual(await persistResult(next, payload, options), reference);
  const loaded = await loadResult(store, next.id);
  assert.deepEqual(loaded?.result, payload);
  assert.equal(loaded?.digest, createHash('sha256').update(encodeResult(payload)).digest('hex'));
  await assert.rejects(
    persistResult(
      next,
      {
        ...payload,
        outputCapture: { ...outputCapture, complete: false, reason: 'timeout' },
      },
      options,
    ),
    ResultStorageError,
  );
  assert.deepEqual((await loadResult(store, next.id))?.result.outputCapture, outputCapture);
});

function memoryObjects() {
  const data = new Map<string, Buffer>();
  let writes = 0;
  const objects: import('../src/storage/artifact-objects.ts').ArtifactObjects = {
    location: 'test:private:result-files',
    async put(key, bytes) {
      writes++;
      data.set(key, Buffer.from(bytes));
    },
    async get(key) {
      const bytes = data.get(key);
      if (!bytes) throw new Error('Unavailable');
      return Buffer.from(bytes);
    },
    async delete(key) {
      data.delete(key);
    },
  };
  return { objects, data, writes: () => writes };
}
const externalResult = {
  stdout: 'full captured output',
  stderr: 'full captured error',
  exitCode: 0,
  files: [{ path: 'private.txt', base64: Buffer.from('working file secret').toString('base64') }],
  outputs: [
    {
      name: 'published.txt',
      mime: 'text/plain',
      base64: Buffer.from('published secret').toString('base64'),
    },
  ],
  skills: [{ name: 'skill', files: { 'SKILL.md': 'installed skill secret' } }],
};
async function externalFixture(t: TestContext) {
  const f = await fixture(t),
    memory = memoryObjects();
  f.store.artifactObjects = memory.objects;
  const reservation = await reserveResult(f.store, { ...f.identity, callId: 'external' });
  return { ...f, ...memory, reservation, options: { ...f.options, objects: memory.objects } };
}
void test('v2 stores only file references with full stdout/stderr and reconstructs exact immutable results', async (t) => {
  const f = await externalFixture(t);
  assert.equal(f.reservation.version, 2);
  await probeResult(f.reservation, f.options);
  const reference = await persistResult(f.reservation, externalResult, f.options);
  const [stored] = await f.store.query<{ payload: string }>(
    'SELECT payload FROM result_outbox WHERE id=$1',
    [reference.id],
  );
  assert.doesNotMatch(
    stored.payload,
    /base64|working file secret|published secret|installed skill secret/,
  );
  assert.match(stored.payload, /fileBundle/);
  assert.match(stored.payload, /full captured output/);
  assert.match(stored.payload, /full captured error/);
  assert.deepEqual((await loadResult(f.store, reference.id))?.result, externalResult);
  assert.deepEqual(await persistResult(f.reservation, externalResult, f.options), reference);
  await assert.rejects(
    persistResult(f.reservation, { ...externalResult, stdout: 'changed' }, f.options),
    ResultStorageError,
  );
  assert.deepEqual((await loadResult(f.store, reference.id))?.result, externalResult);
  // Both versions remain provisionable, but neither function may write the other version's reservation.
  await provisionResultWriter(f.admin, { schema: f.schema, role: f.role });
  await assert.rejects(
    probeResult({ ...f.reservation, version: 1, fileStorageLocation: undefined }, f.options),
    ResultStorageError,
  );
  await assert.rejects(
    persistResult(
      { ...f.reservation, version: 1, fileStorageLocation: undefined },
      externalResult,
      f.options,
    ),
    ResultStorageError,
  );
});
void test('v2 rejects inline payloads, foreign bundle keys, capabilities and locations at the database boundary', async (t) => {
  const f = await externalFixture(t);
  const writer = new pg.Client({ connectionString: f.options.databaseUrl });
  await writer.connect();
  t.after(() => writer.end());
  const { externalizeResult } = await import('../src/results/file-objects.ts');
  const envelope = JSON.parse(
    await externalizeResult(f.reservation, externalResult, f.objects),
  ) as { fileBundle: Record<string, unknown> };
  for (const payload of [
    externalResult,
    { fileBundle: null, files: [] },
    {},
    {
      fileBundle: {
        ...envelope.fileBundle,
        key: String(envelope.fileBundle.key).replace(f.reservation.id, randomUUID()),
      },
    },
    { fileBundle: { ...envelope.fileBundle, location: 'other' } },
    { fileBundle: { ...envelope.fileBundle, bytes: -1 } },
  ])
    await assert.rejects(
      writer.query(`SELECT ${f.schema}.result_outbox_v2_put($1,$2,$3,$4,$5)`, [
        f.reservation.id,
        f.reservation.token,
        null,
        f.objects.location,
        JSON.stringify(payload),
      ]),
      /Invalid/,
    );
  for (const reservation of [
    { ...f.reservation, workspaceId: randomUUID() },
    { ...f.reservation, token: '0'.repeat(64) },
    { ...f.reservation, fileStorageLocation: 'other' },
  ])
    await assert.rejects(persistResult(reservation, externalResult, f.options), ResultStorageError);
  assert.equal(await loadResult(f.store, f.reservation.id), null);
});
void test('object failure leaves reservation pending and never falls back; missing files do not hide stdout', async (t) => {
  const f = await externalFixture(t);
  const put = f.objects.put;
  f.objects.put = async () => {
    throw new Error('signed-url-secret');
  };
  await assert.rejects(
    probeResult(f.reservation, f.options),
    (error) =>
      error instanceof ResultStorageError &&
      !error.message.includes('secret') &&
      error.reason === 'file_storage:Error',
  );
  await assert.rejects(persistResult(f.reservation, externalResult, f.options), ResultStorageError);
  assert.equal(await loadResult(f.store, f.reservation.id), null);
  f.objects.put = async (key) => {
    f.data.set(key, Buffer.from('corrupt'));
  };
  await assert.rejects(persistResult(f.reservation, externalResult, f.options), ResultStorageError);
  assert.equal(await loadResult(f.store, f.reservation.id), null);
  f.objects.put = put;
  const ref = await persistResult(f.reservation, externalResult, f.options);
  const saved = [...f.data.entries()];
  f.data.clear();
  await assert.rejects(loadResult(f.store, ref.id), /unavailable/);
  assert.deepEqual((await loadResult(f.store, ref.id, { includeFiles: false }))?.result, {
    stdout: externalResult.stdout,
    stderr: externalResult.stderr,
    exitCode: 0,
  });
  for (const [key, bytes] of saved) f.data.set(key, bytes);
  f.store.artifactObjects = { ...f.objects, location: 'wrong-location' };
  await assert.rejects(loadResult(f.store, ref.id), /configuration/);
  f.store.artifactObjects = f.objects;
  for (const key of f.data.keys()) f.data.set(key, Buffer.from('corrupt'));
  await assert.rejects(loadResult(f.store, ref.id), /integrity/);
});
void test('older database rejects v2 preflight before upload; newer writer retains inline format for legacy reservations', async (t) => {
  const f = await externalFixture(t);
  await f.admin.query(`DROP FUNCTION ${f.schema}.result_outbox_v2_probe(uuid,text,text,text)`);
  const before = f.writes();
  await assert.rejects(
    probeResult(f.reservation, f.options),
    (error) => error instanceof ResultStorageError && error.reason === 'database_rejected:42883',
  );
  await assert.rejects(persistResult(f.reservation, externalResult, f.options), ResultStorageError);
  assert.equal(f.writes(), before);
  f.store.artifactObjects = undefined;
  const legacy = await reserveResult(f.store, { ...f.identity, callId: 'legacy' });
  f.store.artifactObjects = f.objects;
  const ref = await persistResult(legacy, externalResult, f.options);
  assert.equal(f.writes(), before);
  assert.deepEqual((await loadResult(f.store, ref.id))?.result, externalResult);
});

void test('explicit migration preserves original bytes digest, pending receipts and immutable legacy retries', async (t) => {
  const f = await fixture(t),
    memory = memoryObjects();
  const ref = await persistResult(f.reservation, externalResult, f.options);
  const before = await loadResult(f.store, ref.id);
  f.store.artifactObjects = memory.objects;
  const { migrateResultFiles } = await import('../src/results/file-migration.ts');
  const put = memory.objects.put;
  memory.objects.put = async () => {
    throw new Error('Unavailable');
  };
  await assert.rejects(migrateResultFiles(f.store, ref.id), /could not be verified/);
  assert.deepEqual(await loadResult(f.store, ref.id), before);
  memory.objects.put = put;
  assert.equal(await migrateResultFiles(f.store, ref.id), 'migrated');
  assert.equal(await migrateResultFiles(f.store, ref.id), 'already-external');
  assert.deepEqual(await loadResult(f.store, ref.id), before);
  assert.deepEqual(await pendingResults(f.store), [ref]);
  assert.deepEqual(await persistResult(f.reservation, externalResult, f.options), ref);
  await assert.rejects(
    persistResult(f.reservation, { stdout: 'different' }, f.options),
    ResultStorageError,
  );
  const [row] = await f.store.query<{ payload: string }>(
    'SELECT payload FROM result_outbox WHERE id=$1',
    [ref.id],
  );
  assert.doesNotMatch(row.payload, /base64|installed skill secret/);
  await f.store.close();
  const reopened = await Store.open(process.env.TEST_DATABASE_URL!, {
    schema: f.schema,
    artifactObjects: memory.objects,
  });
  t.after(() => reopened.close());
  assert.deepEqual(await loadResult(reopened, ref.id), before);
});
void test('migration preserves noncanonical legacy JSON digests and rolls back reference updates atomically', async (t) => {
  const f = await fixture(t),
    memory = memoryObjects();
  const raw = JSON.stringify(externalResult, null, 2),
    digest = createHash('sha256').update(raw).digest('hex');
  await f.store.query(
    'UPDATE result_outbox SET payload=$2,digest=$3,ready_at=clock_timestamp() WHERE id=$1',
    [f.reservation.id, raw, digest],
  );
  f.store.artifactObjects = memory.objects;
  const { migrateResultFiles } = await import('../src/results/file-migration.ts');
  await assert.rejects(
    f.store.transaction(async () => {
      await migrateResultFiles(f.store, f.reservation.id);
      throw new Error('Rollback');
    }),
    /Rollback/,
  );
  assert.equal(
    (
      await f.store.query<{ payload: string }>('SELECT payload FROM result_outbox WHERE id=$1', [
        f.reservation.id,
      ])
    )[0].payload,
    raw,
  );
  await migrateResultFiles(f.store, f.reservation.id);
  assert.equal((await loadResult(f.store, f.reservation.id))?.digest, digest);
  assert.deepEqual((await loadResult(f.store, f.reservation.id))?.result, externalResult);
});

void test('result verification retries only the same GET on 429 after one upload', async (t) => {
  const payload = Buffer.from('drive test');
  const id = randomUUID();
  const logs: string[] = [];
  t.mock.method(console, 'warn', (line: string) => logs.push(line));
  for (const [operation, status, failures, expectedGets] of [
    ['get', 429, 1, 2],
    ['get', 429, 3, 3],
    ['get', 403, 1, 1],
    ['get', 503, 1, 1],
    ['put', 429, 1, 0],
  ] as const) {
    const keys: string[] = [],
      delays: number[] = [];
    let puts = 0;
    const failure = new ArtifactStorageError('Storage request failed', {
      statusCode: status,
      message: 'secret-signed-url',
    });
    const objects = {
      location: 'test',
      async put() {
        puts++;
        if (operation === 'put') throw failure;
      },
      async get(key: string) {
        keys.push(key);
        if (keys.length <= failures) throw failure;
        return payload;
      },
      async delete() {
        throw new Error('Unexpected delete');
      },
    };
    const uploading = uploadResultFileBundle(objects, id, undefined, payload, async (ms) => {
      delays.push(ms);
    });
    if (operation === 'get' && failures < expectedGets) await uploading;
    else
      await assert.rejects(
        uploading,
        (error) => error === failure && storageErrorCode(error) === `http_${status}`,
      );
    assert.equal(puts, 1);
    assert.equal(keys.length, expectedGets);
    assert.ok(new Set(keys).size <= 1);
    assert.equal(delays.length, Math.max(0, expectedGets - 1));
    assert.ok(delays.every((ms) => ms >= 1000 && ms <= 61000));
  }
  assert.ok(logs.some((line) => line.includes('"httpStatus":429')));
  assert.ok(logs.every((line) => !line.includes('secret-signed-url')));
});
