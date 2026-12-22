import {randomBytes} from 'node:crypto';
import pg from 'pg';
import {migrateTenancy} from '../src/tenancy/schema.ts';
import {TenancyStore} from '../src/tenancy/store.ts';
import {provisionIdentity,revokeMembership} from '../src/tenancy/admin.ts';
import {initializeLegacyStarterFixture} from './helpers/legacy-starters.ts';

/** Actual LOGIN role, no SET ROLE shortcut. No live schema or credentials reused. */
export async function testTenancy(t,{issuer='https://identity.example',subjects=['alice','bob']}={}){
 const adminUrl=process.env.TEST_DATABASE_URL;if(!adminUrl)throw new Error('Use npm test');
 const suffix=randomBytes(8).toString('hex'),schema=`test_tenant_${suffix}`,role=`tenant_runtime_${suffix}`,password=randomBytes(32).toString('hex');
 const admin=new pg.Client({connectionString:adminUrl});await admin.connect();
 await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
 let tenancy;
 t.after(async()=>{await tenancy?.close();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.query(`DROP ROLE ${role}`);await admin.end();});
 await migrateTenancy(adminUrl,{schema,runtimeRole:role});
 const runtime=new URL(adminUrl);runtime.username=role;runtime.password=password;const runtimeUrl=runtime.toString();
 const scopes=[];for(const subject of subjects)scopes.push(await provisionIdentity(adminUrl,{schema,issuer,subject,displayName:subject}));
 tenancy=await TenancyStore.open(runtimeUrl,{schema});
 const stores=scopes.map(scope=>tenancy.scopedStore(scope.workspaceId));
 for(const store of stores)await initializeLegacyStarterFixture(store);
 return {adminUrl,admin,schema,role,runtimeUrl,tenancy,scopes,stores,
  revoke:scope=>revokeMembership(adminUrl,{schema,...scope}),
  // Shorthand for storage tests; integration callers use the arrays above.
  store:tenancy,a:scopes[0],b:scopes[1],A:stores[0],B:stores[1]};
}
