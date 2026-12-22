import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createTenantRuntimeRole, provisionIdentity } from '../src/tenancy/admin.ts';
import { assignCompanyMembership } from '../src/tenancy/companies.ts';
import { adminConnection, migrateTenancy } from '../src/tenancy/schema.ts';
import { issueTeamKey, teamIdentity } from '../src/identity/team-key.ts';
import { provisionResultWriter } from '../src/results/schema.ts';
import { provisionRecoveryPayloadWriter } from '../src/results/journal-schema.ts';
import { resultDatabaseConfig } from '../src/results/writer.ts';

const schema = 'bots_private';
const location = new URL('../.data/', import.meta.url);
const random = () => randomBytes(32).toString('hex');
async function save(file: string, text: string) {
  await mkdir(location, { recursive: true, mode: 0o700 });
  await writeFile(new URL(file, location), text, { flag: 'wx', mode: 0o600 });
}
async function initialize(url: string) {
  const client = await adminConnection(url, schema);
  const web = 'bots_runtime',
    writer = 'bots_writer';
  try {
    if (
      (await client.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])).rowCount ||
      (await client.query('SELECT 1 FROM pg_roles WHERE rolname IN ($1,$2)', [web, writer]))
        .rowCount
    )
      throw new Error('Already initialized');
    const runtimePassword = random(),
      writerPassword = random();
    const connection = (user: string, password: string) => {
      const target = new URL(url);
      target.username = user;
      target.password = password;
      return target.toString();
    };
    // Save generated credentials before DDL so partial setup never loses a password.
    await save(
      'team.env',
      'DATABASE_URL=' +
        connection(web, runtimePassword) +
        '\nRESULT_DATABASE_URL=' +
        connection(writer, writerPassword) +
        '\n',
    );
    await createTenantRuntimeRole(url, { runtimeRole: web, password: runtimePassword });
    await createTenantRuntimeRole(url, { runtimeRole: writer, password: writerPassword });
    await migrateTenancy(url, { schema, runtimeRole: web });
    await client.query('BEGIN');
    await provisionResultWriter(client, { schema, role: writer });
    await provisionRecoveryPayloadWriter(client, { schema, role: writer });
    await client.query('COMMIT');
    console.log('Database initialized. Use the separate service credentials in .data/team.env.');
  } finally {
    await client.end();
  }
}
async function add(url: string, displayName: string) {
  const companyName = process.env.TEAM_NAME?.trim() || 'My team';
  if (companyName.length > 100) throw new Error('Invalid team name');
  const key = issueTeamKey();
  const file = 'member-' + randomUUID() + '.txt';
  await save(file, key + '\n');
  const scope = await provisionIdentity(url, { schema, ...teamIdentity(key), displayName });
  console.log(
    JSON.stringify({ userId: scope.userId, workspaceId: scope.workspaceId, file: '.data/' + file }),
  );
  await assignCompanyMembership(url, { schema, ...scope, companyId: 'team', companyName });
  console.log('Member added. Share the key privately with this person only.');
}
try {
  const [action, name, ...extra] = process.argv.slice(2);
  const url = process.env.TENANCY_ADMIN_DATABASE_URL ?? '';
  resultDatabaseConfig(url);
  if (action === 'init' && !name) await initialize(url);
  else if (action === 'add' && name?.trim() && name.length <= 100 && !extra.length)
    await add(url, name.trim());
  else throw new Error('Invalid team command');
} catch {
  console.error(
    'Team setup failed. Check the README, administrator connection, role and schema state, and .data before trying again. Existing credentials are never replaced.',
  );
  process.exitCode = 1;
}
