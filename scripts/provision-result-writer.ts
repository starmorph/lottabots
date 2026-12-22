import pg from 'pg';
import { provisionResultWriter } from '../src/results/schema.ts';
import { provisionRecoveryPayloadWriter } from '../src/results/journal-schema.ts';

// Explicit administrator command. Passwords and connection URLs never enter argv or output.
const databaseUrl = process.env.RESULT_ADMIN_DATABASE_URL ?? process.env.TENANCY_ADMIN_DATABASE_URL;
const role = process.env.RESULT_WRITER_ROLE;
if (!databaseUrl || !role) throw new Error('Set RESULT_ADMIN_DATABASE_URL and RESULT_WRITER_ROLE');
const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
try {
  await client.connect();
  await client.query('BEGIN');
  await provisionResultWriter(client, {
    schema: process.env.RESULT_DATABASE_SCHEMA ?? 'public',
    role,
  });
  await provisionRecoveryPayloadWriter(client, {
    schema: process.env.RESULT_DATABASE_SCHEMA ?? 'public',
    role,
  });
  await client.query('COMMIT');
  console.log('Result writer functions provisioned.');
} catch {
  await client.query('ROLLBACK').catch(() => {});
  // PostgreSQL diagnostics may contain connection details or query parameters.
  console.error(
    'Result writer provisioning failed. Verify the schema owner and restricted writer role.',
  );
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
