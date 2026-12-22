import { assignCompanyMembership, revokeCompanyMembership } from '../src/tenancy/companies.ts';
import { migrateTenancy } from '../src/tenancy/schema.ts';
import {
  provisionIdentity,
  revokeMembership,
  migrateLegacyOwner,
  createTenantRuntimeRole,
  quarantineRestoredTenancy,
} from '../src/tenancy/admin.ts';
import { inspectTenantSetup } from '../src/tenancy/setup.ts';

// Maintenance credentials come from the invoking environment, never argv,
// checked-in files, browser input, or the hosted runtime's environment.
try {
  const [command, ...args] = process.argv.slice(2),
    options: Record<string, string> = {};
  const allowed: Record<string, string[]> = {
    migrate: ['schema', 'runtime-role'],
    provision: ['schema', 'issuer', 'subject', 'name'],
    revoke: ['schema', 'user-id', 'workspace-id'],
    'assign-company': ['schema', 'user-id', 'workspace-id', 'company-id', 'company-name'],
    'revoke-company': ['schema', 'user-id', 'workspace-id'],
    'import-legacy': ['schema', 'source-schema', 'issuer', 'subject', 'name'],
    'create-role': ['runtime-role'],
    check: ['schema', 'issuer', 'subject', 'client-id', 'app-url', 'mode', 'discover'],
    'quarantine-restore': ['schema', 'database', 'operation-id'],
  };
  if (!allowed[command]) throw new Error('Unknown maintenance command');
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index].slice(2);
    if (
      !/^--[a-z-]+$/.test(args[index]) ||
      !args[index + 1] ||
      args[index + 1].startsWith('--') ||
      !allowed[command].includes(name) ||
      Object.hasOwn(options, name)
    )
      throw new Error('Use supported --option value pairs');
    options[name] = args[index + 1];
  }
  const schema = options.schema || 'public',
    adminUrl = process.env.TENANCY_ADMIN_DATABASE_URL || '';
  let result;
  if (command === 'migrate')
    result = await migrateTenancy(adminUrl, { schema, runtimeRole: options['runtime-role'] });
  else if (command === 'provision')
    result = await provisionIdentity(adminUrl, {
      schema,
      issuer: options.issuer,
      subject: options.subject,
      displayName: options.name,
    });
  else if (command === 'revoke')
    result = await revokeMembership(adminUrl, {
      schema,
      userId: options['user-id'],
      workspaceId: options['workspace-id'],
    });
  else if (command === 'assign-company')
    result = await assignCompanyMembership(adminUrl, {
      schema,
      userId: options['user-id'],
      workspaceId: options['workspace-id'],
      companyId: options['company-id'],
      companyName: options['company-name'],
    });
  else if (command === 'revoke-company')
    result = await revokeCompanyMembership(adminUrl, {
      schema,
      userId: options['user-id'],
      workspaceId: options['workspace-id'],
    });
  else if (command === 'import-legacy')
    result = await migrateLegacyOwner(adminUrl, {
      schema,
      sourceSchema: options['source-schema'] || 'public',
      issuer: options.issuer,
      subject: options.subject,
      displayName: options.name,
    });
  else if (command === 'create-role')
    result = await createTenantRuntimeRole(adminUrl, {
      runtimeRole: options['runtime-role'],
      password: process.env.TENANCY_RUNTIME_PASSWORD,
    });
  else if (command === 'quarantine-restore')
    result = await quarantineRestoredTenancy(adminUrl, {
      schema,
      expectedDatabase: options.database,
      operationId: options['operation-id'],
    });
  else if (command === 'check') {
    if (options.discover !== undefined && !['true', 'false'].includes(options.discover))
      throw new Error('Invalid discovery flag');
    result = await inspectTenantSetup(process.env.TENANCY_RUNTIME_DATABASE_URL || '', {
      schema,
      mode: options.mode || 'oidc',
      issuer: options.issuer,
      subject: options.subject,
      clientId: options['client-id'],
      clientSecret: process.env.OIDC_CLIENT_SECRET,
      appUrl: options['app-url'],
      discover: options.discover === 'true',
    });
    if (!result.ok) process.exitCode = 1;
  }
  console.log(JSON.stringify(result || { ok: true }));
} catch {
  console.error(
    'Tenant maintenance failed. Verify arguments, explicit ownership, database role permissions and stopped app requirements. No credentials are printed.',
  );
  process.exitCode = 1;
}
