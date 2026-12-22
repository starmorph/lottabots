import type { Client } from 'pg';
import { DATA_TABLES, CONTROL_TABLES } from './schema.ts';

/** Shared by startup and read-only setup diagnostics. Never weakens privileges. */
export async function validateTenantDatabase(client: Client, schema: string) {
  const role = (
    await client.query<{
      oid: number;
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreaterole: boolean;
      rolcreatedb: boolean;
    }>(
      'SELECT oid,rolname,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=current_user',
    )
  ).rows[0];
  if (
    role.rolsuper ||
    role.rolbypassrls ||
    role.rolcreaterole ||
    role.rolcreatedb ||
    (await client.query('SELECT 1 FROM pg_auth_members WHERE member=$1', [role.oid])).rowCount
  )
    throw new Error('Tenant runtime requires an unprivileged role without role memberships');
  if (
    (
      await client.query(
        'SELECT 1 FROM pg_database WHERE datname=current_database() AND datdba=$1',
        [role.oid],
      )
    ).rowCount
  )
    throw new Error('Tenant runtime cannot own its database');
  const version = (
    await client.query<{ version: number; runtime_role: string }>(
      'SELECT version,runtime_role FROM tenant_schema WHERE id=1',
    )
  ).rows[0];
  if (version?.version !== 20 || version.runtime_role !== role.rolname)
    throw new Error('Tenant schema requires explicit migration for this runtime role');
  if (
    (
      await client.query<{ allowed: boolean }>(
        "SELECT has_schema_privilege(current_user,$1,'CREATE') AS allowed",
        [schema],
      )
    ).rows[0].allowed
  )
    throw new Error('Tenant runtime cannot create schema objects');
  const tables = (
    await client.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      relowner: number;
      truncate: boolean;
    }>(
      `SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,c.relowner,has_table_privilege(current_user,c.oid,'TRUNCATE') AS truncate FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[])`,
      [schema, DATA_TABLES],
    )
  ).rows;
  if (
    tables.length !== DATA_TABLES.length ||
    tables.some(
      (table: {
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        relowner: number;
        truncate: boolean;
      }) =>
        !table.relrowsecurity ||
        !table.relforcerowsecurity ||
        table.relowner === role.oid ||
        table.truncate,
    )
  )
    throw new Error('Tenant runtime requires forced row security on every data table');
  for (const name of CONTROL_TABLES) {
    const privileges = (
      await client.query<{ mutable: boolean }>(
        "SELECT has_table_privilege(current_user,$1,'INSERT,UPDATE,DELETE,TRUNCATE') AS mutable",
        [`${schema}.${name}`],
      )
    ).rows[0];
    if (privileges.mutable) throw new Error('Tenant runtime cannot mutate identity control tables');
  }
  const coordination = (
    await client.query<{ unsafe: boolean }>(
      "SELECT (relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) OR has_table_privilege(current_user,oid,'INSERT,DELETE,TRUNCATE')) AS unsafe FROM pg_class WHERE oid='runtime_ownership'::regclass",
    )
  ).rows[0];
  if (!coordination || coordination.unsafe)
    throw new Error('Invalid runtime ownership table privileges');
  return {
    schemaVersion: version.version,
    runtimeRole: role.rolname,
    privateTables: tables.length,
  };
}
