import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { record } from '../shared/contracts/validation.ts';

type ExitResult = { code: number | null; signal: NodeJS.Signals | null };
async function storeFixture(t: TestContext, beforeClose: () => Promise<void>) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_entrypoint_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    try {
      await beforeClose();
    } finally {
      try {
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await admin.end();
      }
    }
  });
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  await store.close();
  return schema;
}

const root = fileURLToPath(new URL('..', import.meta.url));
function list(value: unknown): unknown[] {
  assert.ok(Array.isArray(value), 'Blueprint collection must be an array');
  return value;
}
async function productionStartCommand(): Promise<string> {
  const blueprint: unknown = parse(
    await readFile(new URL('../render.yaml', import.meta.url), 'utf8'),
  );
  const services = list(record(blueprint).projects)
    .flatMap((project) => list(record(project).environments))
    .flatMap((environment) => list(record(environment).services))
    .map(record)
    .filter((service) => service.type === 'web' && service.name === 'render-bots-app');
  assert.equal(services.length, 1, "Expected one production LottaBots web service");
  const command = services[0].startCommand;
  assert.ok(
    typeof command === 'string' && command.length > 0,
    'Production startCommand is required',
  );
  return command;
}

async function reservePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    port: address.port,
    release: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

void test(
  'the production Blueprint start command serves cold startup and forwards SIGTERM to the runtime',
  { timeout: 70000 },
  async (t) => {
    await access(new URL('../.output/server/index.mjs', import.meta.url));
    let cleanup = async () => {};
    const schema = await storeFixture(t, () => cleanup());
    const ports = await Promise.all([reservePort(), reservePort()]);
    const [port, frontendPort] = ports.map((entry) => entry.port);
    await Promise.all(ports.map((entry) => entry.release()));
    const password = 'entrypoint-password-fixture',
      bridgeSecret = 'entrypoint-bridge-fixture-'.repeat(3),
      appUrl = 'https://entrypoint.example';
    const startCommand = await productionStartCommand();
    // Replace the shell with the configured executable so the signal reaches
    // exactly the process Render is instructed to start, including any wrapper.
    const child = spawn('/bin/sh', ['-c', `exec ${startCommand}`], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: {
        PATH: process.env.PATH || '',
        NODE_ENV: 'production',
        DATABASE_URL: process.env.TEST_DATABASE_URL,
        DATABASE_SCHEMA: schema,
        APP_URL: appUrl,
        PUBLIC_URL: appUrl,
        APP_PASSWORD: password,
        BRIDGE_SECRET: bridgeSecret,
        PORT: String(port),
        HOSTED_FRONTEND_PORT: String(frontendPort),
        EXECUTION_ENABLED: 'false',
        AGENT_CONFIGURED: 'false',
        MULTI_USER: 'false',
        HOSTED_OVERLAP_ENABLED: 'false',
        TRUSTED_PROXY_HOPS: '0',
      },
    });
    let output = '',
      result: ExitResult | undefined,
      launcherExit: ExitResult | undefined;
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-16000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('exit', (code, signal) => {
      launcherExit = { code, signal };
    });
    const exited = new Promise<ExitResult>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        result = { code, signal };
        resolve(result);
      });
    });
    const diagnostic = () =>
      [process.env.TEST_DATABASE_URL, password, bridgeSecret]
        .filter((value): value is string => typeof value === 'string')
        .reduce((text, secret) => text.split(secret).join('[redacted]'), output);
    cleanup = async () => {
      if (!result) {
        child.kill('SIGTERM');
        await Promise.race([exited, delay(3000)]);
      }
      // A wrapper can exit while descendants keep its pipes and HTTP server
      // alive. Always clean the isolated group, even after the wrapper exited.
      try {
        if (process.platform === 'win32') {
          if (!result) child.kill('SIGKILL');
        } else if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (record(error).code !== 'ESRCH') throw error;
      }
      if (!result) await exited;
    };
    const base = `http://127.0.0.1:${port}`,
      deadline = Date.now() + 25000;
    let ready = false;
    while (Date.now() < deadline) {
      if (result) {
        assert.notEqual(
          result.code,
          13,
          `Hosted entrypoint hit an unsettled top-level await:\n${diagnostic()}`,
        );
        assert.fail(
          `Hosted entrypoint exited before readiness (${result.code}/${result.signal}):\n${diagnostic()}`,
        );
      }
      try {
        const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) });
        ready = response.status === 200;
        await response.body?.cancel();
      } catch {}
      if (ready) break;
      await delay(50);
    }
    assert.equal(ready, true, `Hosted entrypoint never became ready:\n${diagnostic()}`);
    const frontend = await fetch(base + '/');
    assert.equal(frontend.status, 200);
    assert.match(frontend.headers.get('content-type') || '', /text\/html/);
    await frontend.body?.cancel();
    assert.equal((await fetch(base + '/api/state')).status, 401);
    const login = await fetch(base + '/login', {
      method: 'POST',
      headers: { Origin: appUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    await login.body?.cancel();
    const state = await fetch(base + '/api/state', { headers: { Cookie: cookie } });
    assert.equal(state.status, 200);
    const payload: unknown = await state.json();
    assert.equal(record(payload).executionEnabled, false);
    assert.ok(Array.isArray(record(payload).bots));
    assert.equal(child.kill('SIGTERM'), true);
    let timer: NodeJS.Timeout | undefined;
    let ended: ExitResult | null;
    try {
      ended = await Promise.race([
        exited,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 10000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!ended) {
      let status: number | null = null;
      try {
        const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) });
        status = response.status;
        await response.body?.cancel();
      } catch {}
      assert.fail(
        `Production startCommand ${JSON.stringify(startCommand)} did not stop after SIGTERM; launcher=${JSON.stringify(launcherExit)}, health=${status}:\n${diagnostic()}`,
      );
    }
    assert.equal(ended.signal, null, diagnostic());
    assert.equal(ended.code, 0, diagnostic());
    assert.notEqual(ended.code, 13);
    assert.doesNotMatch(output, /unsettled top-level await/i);
  },
);
