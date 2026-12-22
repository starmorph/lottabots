import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { record } from '../shared/contracts/validation.ts';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const data = join(root, '.data'),
  cluster = join(data, 'postgres'),
  metadata = join(data, 'postgres-local.json');
function binaries() {
  for (const dir of [
    process.env.PG_BIN,
    '/opt/homebrew/opt/postgresql@15/bin',
    '/opt/homebrew/opt/postgresql@16/bin',
    '/usr/lib/postgresql/16/bin',
    '/usr/lib/postgresql/15/bin',
  ].filter((dir): dir is string => typeof dir === 'string'))
    if (existsSync(join(dir, 'initdb'))) return dir;
  throw new Error('Install PostgreSQL 15+ or set PG_BIN to its bin directory');
}
function run(bin: string, args: readonly string[]) {
  const r = spawnSync(join(binaries(), bin), args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${bin}: ${r.stderr || r.stdout || r.error}`);
  return r.stdout;
}
function localDatabaseMetadata(): { port: number; url: string } {
  if (!existsSync(metadata)) throw new Error('Run npm run db:start first, or set DATABASE_URL');
  const value = record(JSON.parse(readFileSync(metadata, 'utf8')) as unknown);
  if (
    typeof value.url !== 'string' ||
    !/^postgres(?:ql)?:\/\//.test(value.url) ||
    typeof value.port !== 'number' ||
    !Number.isSafeInteger(value.port) ||
    value.port < 1 ||
    value.port > 65535
  )
    throw new Error('Invalid local Postgres connection record');
  return { port: value.port, url: value.url };
}
export function localDatabaseUrl(): string {
  return localDatabaseMetadata().url;
}
export async function ensureLocalPostgres() {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  if (!existsSync(metadata)) {
    if (existsSync(cluster))
      throw new Error(
        'Postgres directory already exists without its local connection record; inspect it before proceeding',
      );
    const port = 55439,
      password = randomBytes(32).toString('hex');
    writeFileSync(
      metadata,
      JSON.stringify({
        port,
        url: `postgresql://render_bots:${password}@127.0.0.1:${port}/render_bots`,
      }),
      { mode: 0o600, flag: 'wx' },
    );
  }
  const { port, url } = localDatabaseMetadata();
  if (!existsSync(join(cluster, 'PG_VERSION'))) {
    const passwordFile = join(data, 'postgres-init-password');
    writeFileSync(passwordFile, new URL(url).password, { mode: 0o600 });
    try {
      run('initdb', [
        '-D',
        cluster,
        '-U',
        'render_bots',
        '--auth=scram-sha-256',
        '--pwfile',
        passwordFile,
        '--encoding=UTF8',
        '--locale=C',
        '--no-instructions',
      ]);
    } finally {
      unlinkSync(passwordFile);
    }
    writeFileSync(
      join(cluster, 'postgresql.auto.conf'),
      `listen_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = ''\n`,
      { mode: 0o600 },
    );
  }
  const status = spawnSync(join(binaries(), 'pg_ctl'), ['-D', cluster, 'status'], {
    encoding: 'utf8',
  });
  if (status.status !== 0)
    run('pg_ctl', ['-D', cluster, '-l', join(data, 'postgres.log'), '-w', 'start']);
  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    if (!(await client.query("SELECT 1 FROM pg_database WHERE datname='render_bots'")).rowCount)
      await client.query('CREATE DATABASE render_bots');
  } finally {
    await client.end();
  }
  return url;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2] || 'start';
  if (command === 'start') {
    await ensureLocalPostgres();
    console.log(
      `Local Postgres ready at 127.0.0.1:${localDatabaseMetadata().port}/render_bots. Data: .data/postgres`,
    );
  } else if (command === 'stop') {
    run('pg_ctl', ['-D', cluster, '-m', 'fast', '-w', 'stop']);
    console.log('Local Postgres stopped. Data retained.');
  } else if (command === 'status') console.log(run('pg_ctl', ['-D', cluster, 'status']));
  else throw new Error('Use start, stop, or status');
}
