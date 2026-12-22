import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {testTenancy} from './tenancy-database.mjs';
import {CONTROL_TABLES,migrateTenancy} from '../src/tenancy/schema.ts';
import {TenancyStore} from '../src/tenancy/store.ts';

test('tenant v5 requires explicit v14 migration with narrowly granted ownership metadata and unchanged identity controls',async t=>{
 const f=await testTenancy(t);
 const controlGrants=async()=>(await f.admin.query(`
  SELECT c.relname,c.relacl::text AS acl,pg_get_userbyid(c.relowner) AS owner
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) ORDER BY c.relname`,[f.schema,CONTROL_TABLES])).rows;
 const beforeGrants=await controlGrants();
 await f.tenancy.close();
 // Recreate the actual preceding schema boundary; startup must not run DDL.
 await f.admin.query(`DROP TABLE ${f.schema}.notification_presence,${f.schema}.notification_outbox,${f.schema}.notification_installations,${f.schema}.workspace_model_settings,${f.schema}.bot_credential_operations,${f.schema}.bot_sandbox_bindings,${f.schema}.runtime_ownership,${f.schema}.result_outbox,${f.schema}.bot_secret_requests,${f.schema}.bot_vault_secrets,${f.schema}.recovery_payloads; UPDATE ${f.schema}.tenant_schema SET version=5 WHERE id=1`);
 await assert.rejects(TenancyStore.open(f.runtimeUrl,{schema:f.schema}),/requires explicit migration/);
 assert.equal((await f.admin.query(`SELECT version FROM ${f.schema}.tenant_schema WHERE id=1`)).rows[0].version,5);
 assert.equal((await f.admin.query('SELECT to_regclass($1) AS relation',[`${f.schema}.runtime_ownership`])).rows[0].relation,null);
 await migrateTenancy(f.adminUrl,{schema:f.schema,runtimeRole:f.role});
 assert.equal((await f.admin.query(`SELECT version FROM ${f.schema}.tenant_schema WHERE id=1`)).rows[0].version,20);
 assert.deepEqual(await controlGrants(),beforeGrants);
 const raw=new pg.Client({connectionString:f.runtimeUrl,options:`-c search_path=${f.schema},pg_catalog`});
 let owner;
 await raw.connect();
 try {
  const privileges=(await raw.query(`SELECT
   has_table_privilege(current_user,'runtime_ownership','SELECT') AS select_allowed,
   has_table_privilege(current_user,'runtime_ownership','UPDATE') AS update_allowed,
   has_table_privilege(current_user,'runtime_ownership','INSERT') AS insert_allowed,
   has_table_privilege(current_user,'runtime_ownership','DELETE') AS delete_allowed,
   has_table_privilege(current_user,'runtime_ownership','TRUNCATE') AS truncate_allowed,
   has_table_privilege(current_user,'runtime_ownership','REFERENCES') AS references_allowed,
   has_table_privilege(current_user,'runtime_ownership','TRIGGER') AS trigger_allowed,
   relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) AS table_owner
   FROM pg_class WHERE oid='runtime_ownership'::regclass`)).rows[0];
  assert.deepEqual(privileges,{select_allowed:true,update_allowed:true,insert_allowed:false,delete_allowed:false,truncate_allowed:false,references_allowed:false,trigger_allowed:false,table_owner:false});
  assert.equal((await raw.query('UPDATE runtime_ownership SET generation=generation WHERE id=true')).rowCount,1);
  for(const statement of [
   'INSERT INTO runtime_ownership(id) VALUES(false)',
   'DELETE FROM runtime_ownership WHERE false',
   'TRUNCATE runtime_ownership',
   'ALTER TABLE runtime_ownership ADD COLUMN forbidden text',
   'UPDATE tenant_memberships SET active=false WHERE false',
   "UPDATE tenant_identities SET subject='forged' WHERE false",
  ])await assert.rejects(raw.query(statement),error=>error.code==='42501');
  for(const name of CONTROL_TABLES){
   const row=(await raw.query("SELECT has_table_privilege(current_user,$1,'INSERT,UPDATE,DELETE,TRUNCATE') AS mutable",[`${f.schema}.${name}`])).rows[0];
   assert.equal(row.mutable,false,`${name} remains read-only to the runtime`);
  }
  owner=await TenancyStore.open(f.runtimeUrl,{schema:f.schema});
  assert.deepEqual(await owner.resolveIdentity({issuer:'https://identity.example',subject:'alice'}),f.scopes[0]);
  assert.deepEqual(await owner.resolveIdentity({issuer:'https://identity.example',subject:'bob'}),f.scopes[1]);
  const ownership=(await raw.query('SELECT * FROM runtime_ownership')).rows;
  const tableOid=(await raw.query("SELECT 'runtime_ownership'::regclass::oid AS oid")).rows[0].oid;
  await owner.close();
  await migrateTenancy(f.adminUrl,{schema:f.schema,runtimeRole:f.role});
  assert.deepEqual((await raw.query('SELECT * FROM runtime_ownership')).rows,ownership,'Second migration preserves the ownership generation');
  assert.equal((await raw.query("SELECT 'runtime_ownership'::regclass::oid AS oid")).rows[0].oid,tableOid);
  assert.deepEqual(await controlGrants(),beforeGrants);
  owner=await TenancyStore.open(f.runtimeUrl,{schema:f.schema});
  assert.equal(BigInt(owner.ownership.generation),BigInt(ownership[0].generation)+1n);
  assert.deepEqual(await owner.resolveIdentity({issuer:'https://identity.example',subject:'alice'}),f.scopes[0]);
 }finally{await owner?.close();await raw.end();}
});
