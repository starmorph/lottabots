/** Real OpenBao test with synthetic secrets. Owns and removes all containers/volumes it creates. */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { TransitCipher } from '../src/vault/cipher.ts';
import { isRecord } from '../shared/contracts/validation.ts';

const name = `render-bots-vault-test-${randomBytes(5).toString('hex')}`;
const image = `${name}:image`,
  volume = `${name}-data`,
  backup = `${name}-backup`;
const dir = mkdtempSync(join(tmpdir(), 'bot-vault-tls-'));
const containers: string[] = [],
  volumes: string[] = [];
const canary = 'synthetic-vault-canary-' + randomBytes(16).toString('hex');
const issuedSecrets: string[] = [];
function docker(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return execFileSync('docker', args, {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
function api(address: string, path: string, body: unknown, token?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request(
      new URL('/v1/' + path, address),
      {
        method: body === undefined ? 'GET' : 'POST',
        ca: env.BOT_VAULT_TLS_CERT_PEM,
        servername: 'render-bots-vault',
        signal: AbortSignal.timeout(2000),
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'X-Vault-Token': token } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode === 204) {
            resolve({});
            return;
          }
          if (res.statusCode !== 200) {
            reject(new Error(`OpenBao status ${res.statusCode}`));
            return;
          }
          try {
            const json: unknown = JSON.parse(Buffer.concat(chunks).toString());
            resolve(json);
          } catch {
            reject(new Error('Invalid test response'));
          }
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const env: NodeJS.ProcessEnv = { ...process.env };
const ctx = {
  workspaceId: 'workspace-a',
  botId: 'scout',
  secretId: 'secret-a',
  version: 'version-a',
};
function cipher(address: string, servername = 'render-bots-vault') {
  return new TransitCipher({
    address,
    roleId: 'render-bots-gateway',
    secretId: env.BOT_VAULT_SECRET_ID ?? '',
    ca: env.BOT_VAULT_TLS_CERT_PEM ?? '',
    servername,
  });
}
async function ready(address: string) {
  for (let i = 0; i < 50; i++) {
    try {
      const health = await api(address, 'sys/health', undefined);
      if (isRecord(health) && health.initialized === true && health.sealed === false) return;
    } catch {
      /* Startup. */
    }
    await delay(200);
  }
  throw new Error('OpenBao did not unseal');
}
function run(container: string, disk: string) {
  containers.push(container);
  docker(
    [
      'run',
      '-d',
      '--name',
      container,
      '-p',
      '127.0.0.1::8200',
      '-v',
      `${disk}:/var/data/openbao`,
      ...Object.keys(env)
        .filter((k) => k.startsWith('BOT_VAULT_'))
        .flatMap((k) => ['-e', k]),
      image,
    ],
    env,
  );
  return address(container);
}
function address(container: string) {
  const port = docker(['port', container, '8200/tcp']).split(':').at(-1);
  return `https://127.0.0.1:${port}`;
}
try {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(dir, 'key.pem'),
      '-out',
      join(dir, 'cert.pem'),
      '-days',
      '2',
      '-subj',
      '/CN=render-bots-vault',
      '-addext',
      'subjectAltName=DNS:render-bots-vault',
    ],
    { stdio: 'ignore' },
  );
  for (const key of [
    'BOT_VAULT_SEAL_SEED',
    'BOT_VAULT_SECRET_ID',
    'BOT_VAULT_OPERATOR_SECRET_ID',
    'BOT_VAULT_WORKER_SECRET_ID',
  ])
    env[key] = randomBytes(32).toString('base64url');
  env.BOT_VAULT_TLS_CERT_PEM = readFileSync(join(dir, 'cert.pem'), 'utf8');
  env.BOT_VAULT_TLS_KEY_PEM = readFileSync(join(dir, 'key.pem'), 'utf8');
  docker(['build', '-q', '-t', image, 'infra/openbao']);
  for (const v of [volume, backup]) {
    docker(['volume', 'create', v]);
    volumes.push(v);
  }
  let url = run(name, volume);
  await ready(url);
  await assert.rejects(cipher(url, 'wrong-vault.example').seal(canary, ctx));
  const roleToken = async (role: string, secretId: string | undefined) => {
    const login = await api(url, 'auth/approle/login', {
      role_id: 'render-bots-' + role,
      secret_id: secretId,
    });
    assert(isRecord(login) && isRecord(login.auth) && typeof login.auth.client_token === 'string');
    return login.auth.client_token;
  };
  const gateway = await roleToken('gateway', env.BOT_VAULT_SECRET_ID);
  const worker = await roleToken('worker', env.BOT_VAULT_WORKER_SECRET_ID);
  await api(url, 'providers/gemini', { key: canary }, gateway);
  const stored = await api(url, 'providers/gemini', undefined, worker);
  assert(isRecord(stored) && isRecord(stored.data) && stored.data.key === canary);
  await assert.rejects(api(url, 'providers/gemini', undefined, gateway), /403/);
  await assert.rejects(api(url, 'providers/gemini', { key: canary }, worker), /403/);
  await assert.rejects(api(url, 'transit/encrypt/bot-secrets', {}, worker), /403/);
  const sealed = await cipher(url).seal(canary, ctx);
  assert.ok(!sealed.includes(canary));
  assert.equal((await cipher(url).open(sealed, ctx)).toString(), canary);
  for (const change of [
    { workspaceId: 'workspace-b' },
    { botId: 'maker' },
    { secretId: 'secret-b' },
    { version: 'version-b' },
  ])
    await assert.rejects(cipher(url).open(sealed, { ...ctx, ...change }));
  const login = await api(url, 'auth/approle/login', {
    role_id: 'render-bots-operator',
    secret_id: env.BOT_VAULT_OPERATOR_SECRET_ID,
  });
  assert.ok(isRecord(login) && isRecord(login.auth) && typeof login.auth.client_token === 'string');
  const context = Buffer.from(
    JSON.stringify(['render-bots-vault-v1', ctx.workspaceId, ctx.botId, ctx.secretId, ctx.version]),
  ).toString('base64');
  await assert.rejects(
    api(
      url,
      'transit/decrypt/bot-secrets',
      { ciphertext: sealed, context },
      login.auth.client_token,
    ),
  );
  for (const role of ['render-bots-gateway', 'render-bots-operator']) {
    const issued = await api(
      url,
      `auth/approle/role/${role}/secret-id`,
      {},
      login.auth.client_token,
    );
    assert.ok(isRecord(issued) && isRecord(issued.data));
    const secretId = issued.data.secret_id,
      accessor = issued.data.secret_id_accessor;
    assert.ok(typeof secretId === 'string' && typeof accessor === 'string');
    const session = await api(url, 'auth/approle/login', { role_id: role, secret_id: secretId });
    assert.ok(isRecord(session) && isRecord(session.auth));
    assert.ok(
      typeof session.auth.client_token === 'string' && typeof session.auth.accessor === 'string',
    );
    issuedSecrets.push(secretId, session.auth.client_token);
    await api(
      url,
      'auth/token/revoke-accessor',
      { accessor: session.auth.accessor },
      login.auth.client_token,
    );
    await assert.rejects(
      api(
        url,
        'transit/encrypt/bot-secrets',
        { plaintext: Buffer.from(canary).toString('base64'), context },
        session.auth.client_token,
      ),
    );
    await api(
      url,
      `auth/approle/role/${role}/secret-id-accessor/destroy`,
      { secret_id_accessor: accessor },
      login.auth.client_token,
    );
    await assert.rejects(api(url, 'auth/approle/login', { role_id: role, secret_id: secretId }));
  }
  await api(url, 'transit/keys/bot-secrets/rotate', {}, login.auth.client_token);
  const rewrapped = await api(
    url,
    'transit/rewrap/bot-secrets',
    { ciphertext: sealed, context },
    login.auth.client_token,
  );
  assert.ok(
    isRecord(rewrapped) &&
      isRecord(rewrapped.data) &&
      typeof rewrapped.data.ciphertext === 'string',
  );
  assert.ok(rewrapped.data.ciphertext.startsWith('vault:v2:'));
  assert.equal((await cipher(url).open(rewrapped.data.ciphertext, ctx)).toString(), canary);
  docker(['restart', name]);
  url = address(name);
  await ready(url);
  assert.equal((await cipher(url).open(sealed, ctx)).toString(), canary);
  // Cold, consistent volume copy models restoring the encrypted disk with the original seal seed.
  docker(['stop', name]);
  docker([
    'run',
    '--rm',
    '--entrypoint',
    '/bin/sh',
    '-v',
    `${volume}:/source:ro`,
    '-v',
    `${backup}:/target`,
    image,
    '-c',
    'cp -a /source/. /target/',
  ]);
  const restored = run(name + '-restore', backup);
  await ready(restored);
  assert.equal((await cipher(restored).open(sealed, ctx)).toString(), canary);
  for (const container of containers) {
    const result = spawnSync('docker', ['logs', container], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    const logs = result.stdout + result.stderr;
    for (const value of [
      ...issuedSecrets,
      canary,
      env.BOT_VAULT_SEAL_SEED,
      env.BOT_VAULT_SECRET_ID,
      env.BOT_VAULT_OPERATOR_SECRET_ID,
    ])
      if (value) assert.ok(!logs.includes(value), 'Secret in logs');
  }
  console.log(
    'PASS: TLS, encryption, workspace/bot/id/version binding, operator endpoint denial, AppRole/token revocation, rewrap, restart and cold disk restore.',
  );
} finally {
  for (const container of containers.reverse()) {
    try {
      docker(['rm', '-f', container]);
    } catch {
      /* May have failed before creation. */
    }
  }
  for (const v of volumes) {
    try {
      docker(['volume', 'rm', v]);
    } catch {
      /* Reported by subsequent inventory if needed. */
    }
  }
  try {
    docker(['image', 'rm', image]);
  } catch {
    /* Build may have failed. */
  }
  rmSync(dir, { recursive: true, force: true });
}
