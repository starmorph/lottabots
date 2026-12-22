import {after, type TestContext} from 'node:test';
import {randomBytes} from 'node:crypto';
import pg from 'pg';
import {Store} from '../../src/store.ts';
import {TenancyStore} from '../../src/tenancy/store.ts';
import {migrateTenancy} from '../../src/tenancy/schema.ts';
import {provisionIdentity} from '../../src/tenancy/admin.ts';
import {initializeLegacyStarterFixture} from './legacy-starters.ts';

const cleanups: Array<()=>Promise<void>>=[];
after(async()=>{for (const cleanup of cleanups) await cleanup();});

function testUrl() {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through npm test');
  return process.env.TEST_DATABASE_URL;
}
export async function testStore(_t: TestContext, {legacyStarters=true}={}) {
  const url=testUrl(),schema=`test_model_${randomBytes(8).toString('hex')}`;
  const admin=new pg.Client({connectionString:url}); await admin.connect();
  let store: Store | undefined;
  cleanups.push(async()=>{await store?.close();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();});
  await admin.query(`CREATE SCHEMA ${schema}`);
  store=await Store.open(url,{schema});
  if(legacyStarters) await initializeLegacyStarterFixture(store);
  return store;
}
export async function testTenancy(t: TestContext, {legacyStarters=true}={}) {
  const url=testUrl(),suffix=randomBytes(8).toString('hex'),schema=`test_model_${suffix}`,role=`model_runtime_${suffix}`,password=randomBytes(32).toString('hex');
  const admin=new pg.Client({connectionString:url}); await admin.connect();
  let tenancy: TenancyStore | undefined;
  t.after(async()=>{await tenancy?.close();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.query(`DROP ROLE IF EXISTS ${role}`);await admin.end();});
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
  await migrateTenancy(url,{schema,runtimeRole:role});
  const a=await provisionIdentity(url,{schema,issuer:'https://example.test',subject:'alice'});
  const b=await provisionIdentity(url,{schema,issuer:'https://example.test',subject:'bob'});
  const runtime=new URL(url);runtime.username=role;runtime.password=password;
  tenancy=await TenancyStore.open(runtime.toString(),{schema});
  if(legacyStarters) for(const scope of [a,b]) await initializeLegacyStarterFixture(tenancy.scopedStore(scope.workspaceId));
  return {A:tenancy.scopedStore(a.workspaceId),B:tenancy.scopedStore(b.workspaceId),a,b,tenancy,admin,schema,role,adminUrl:url,runtimeUrl:runtime.toString()};
}
