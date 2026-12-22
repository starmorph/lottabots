import { spawn } from 'node:child_process';
import { ensureLocalPostgres } from './local-postgres.ts';
const concurrency = process.env.TEST_CONCURRENCY;
if (
  concurrency !== undefined &&
  (!/^\d+$/.test(concurrency) || Number(concurrency) < 1 || Number(concurrency) > 32)
)
  throw new Error('TEST_CONCURRENCY must be an integer from 1 to 32');
const url = process.env.TEST_DATABASE_URL || (await ensureLocalPostgres());
const child = spawn(
  process.execPath,
  [
    '--test',
    ...(concurrency ? ['--test-concurrency=' + concurrency] : []),
    'test/*.test.mjs',
    'test/*.test.ts',
  ],
  {
    stdio: 'inherit',
    env: { ...process.env, TEST_DATABASE_URL: url },
  },
);
child.on('exit', (code) => process.exit(code ?? 1));
