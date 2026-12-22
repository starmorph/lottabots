import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { record } from '../shared/contracts/validation.ts';
const stores: Store[] = [], schemas: string[] = [];
async function testStore() {
  const url=process.env.TEST_DATABASE_URL; if(!url)throw new Error('Missing test database');
  const schema='connection_persistence_'+randomBytes(8).toString('hex');
  const admin=new pg.Client({connectionString:url});await admin.connect();
  try{await admin.query(`CREATE SCHEMA ${schema}`);}finally{await admin.end();}
  schemas.push(schema);const store=await Store.open(url,{schema});
  await initializeLegacyStarterFixture(store);stores.push(store);return store;
}
after(async()=>{for(const store of stores)await store.close();if(!schemas.length)return;const admin=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await admin.connect();try{for(const schema of schemas)await admin.query(`DROP SCHEMA ${schema} CASCADE`);}finally{await admin.end();}});
import { persistentService, testCipher, access, refresh, idToken, oauth } from './helpers/connection-persistence.ts';
import { ConnectionCredentials } from '../src/storage/connection-credentials.ts';
import type { VaultCipher } from '../src/vault/cipher.ts';

const exec=promisify(execFile);
test('a separate cold process restores encrypted OAuth and grants without authorization or action replay',async()=>{
  const schema='connector_restart_'+randomBytes(8).toString('hex');
  const admin=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const first=await exec(process.execPath,['test/helpers/connection-restart-child.ts',schema,'connect']);
    assert.ok(JSON.parse(first.stdout.trim().split("\n").at(-1) ?? "").id);
    const rows=(await admin.query(`SELECT * FROM ${schema}.connection_oauth_credentials`)).rows;
    for(const secret of [access,refresh,idToken])assert.ok(!JSON.stringify(rows).includes(secret));
    const second=await exec(process.execPath,['test/helpers/connection-restart-child.ts',schema,'read']);
    const result=JSON.parse(second.stdout.trim().split("\n").at(-1) ?? "");
    assert.equal(result.status,'connected');assert.equal(result.tools[0].available,true);
    assert.deepEqual(result.observed,{exchanges:0,refreshes:0,calls:1,lists:0,initializations:0});
    assert.equal(result.result.isError,false);
    for(const secret of [access,refresh,idToken,'ciphertext'])assert.ok(!second.stdout.includes(secret));
  } finally {await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
test('an MCP connection restored after a restart initializes its session before the first tool call',async t=>{
  // Production restores connections from saved credentials after every deploy.
  // The restored client had never run the MCP handshake, so its first call failed.
  const store=await testStore();
  const first=await persistentService(store,{transport:'mcp'});
  const id=await first.connect();
  await first.service.grant(id,{botId:'scout',tools:['read'],allowWrites:false});
  first.service.close();
  const next=await persistentService(store,{transport:'mcp'});t.after(()=>next.service.close());
  const result=await next.execute(id);
  assert.equal(record(result).isError,false);
  assert.deepEqual(next.observed,{exchanges:0,refreshes:0,calls:1,lists:0,initializations:1});
});
test('browser expiry and logout do not revoke a saved connection; explicit disconnect does',async t=>{
  const store=await testStore();let now=1000;
  const f=await persistentService(store,{now:()=>now});t.after(()=>f.service.close());
  const id=await f.connect();f.service.clearSession('browser');now+=120000;
  assert.equal((await f.service.state()).connections[0].status,'connected');
  await f.service.disconnect(id);
  assert.equal((await store.query('SELECT * FROM connection_oauth_credentials')).length,0);
  f.service.close();const next=await persistentService(store,{now:()=>now});t.after(()=>next.service.close());
  assert.equal((await next.service.state()).connections[0].status,'not_connected');
});
test('expired credentials renew once under concurrent callers and save rotated tokens',async t=>{
  const store=await testStore();let now=1000;
  const f=await persistentService(store,{now:()=>now});t.after(()=>f.service.close());const id=await f.connect();
  now+=3600001;
  await Promise.all([f.service.check(id),f.service.check(id),f.service.check(id)]);
  assert.equal(f.observed.refreshes,1);
  const vault=new ConnectionCredentials(store,testCipher());
  const saved=await vault.load(await f.service.repository.connection(id));
  assert.equal(saved?.tokens.accessToken,'rotated-access-canary');
  assert.equal(saved?.tokens.refreshToken,'rotated-refresh-canary');
  assert.ok(!JSON.stringify(saved).includes(idToken));
  f.service.close();const next=await persistentService(store,{now:()=>now});t.after(()=>next.service.close());
  assert.equal((await next.service.state()).connections[0].status,'connected');assert.equal(next.observed.refreshes,0);
});
test('an uncertain refresh is never retried, including after replacement',async t=>{
  const store=await testStore();let now=1000;
  const f=await persistentService(store,{now:()=>now});const id=await f.connect();f.service.close();now+=3600001;
  let calls=0;
  const fetch=async()=>{calls++;throw new Error(refresh);};
  const next=await persistentService(store,{now:()=>now,fetch});t.after(()=>next.service.close());
  await assert.rejects(next.service.check(id),{code:'reconnect_required'});
  assert.equal((await next.service.state()).connections[0].status,'reconnect_required');
  assert.equal(calls,1);assert.ok(!JSON.stringify(await next.service.state()).includes(refresh));
  next.service.close();const again=await persistentService(store,{now:()=>now,fetch});t.after(()=>again.service.close());
  assert.equal((await again.service.state()).connections[0].status,'reconnect_required');assert.equal(calls,1);
  await again.service.disconnect(id);
});
test('provider lifetimes are preserved, including tokens without expiry; no session limit is invented',async t=>{
  const store=await testStore();let now=1000;
  const f=await persistentService(store,{now:()=>now,tokenResponse:{expires_in:undefined,refresh_token:undefined}});t.after(()=>f.service.close());await f.connect();f.service.close();now+=30*86400000;
  const next=await persistentService(store,{now:()=>now});t.after(()=>next.service.close());
  assert.equal((await next.service.state()).connections[0].status,'connected');assert.equal(next.observed.exchanges,0);
});
test('expired access without a refresh token requires reconnect instead of reusing an expired token',async t=>{
  const store=await testStore();let now=1000;
  const f=await persistentService(store,{now:()=>now,tokenResponse:{refresh_token:undefined}});t.after(()=>f.service.close());await f.connect();now+=3600001;
  assert.equal((await f.service.state()).connections[0].status,'reconnect_required');assert.equal(f.observed.refreshes,0);
});
test('ciphertext is bound to connection, owner and endpoint; changed client cannot renew',async t=>{
  const store=await testStore(),f=await persistentService(store);t.after(()=>f.service.close());const id=await f.connect();
  const c=await f.service.repository.connection(id), vault=new ConnectionCredentials(store,testCipher());
  await assert.rejects(vault.load({...c,endpoint:'https://other.example/mcp'}),/storage is unavailable/);
  await assert.rejects(new ConnectionCredentials(store,testCipher(),{workspaceId:'other',userId:'other'}).load(c),/storage is unavailable/);
  const id2=await f.connect();const [row]=await store.query<{version:string;ciphertext:string}>('SELECT version,ciphertext FROM connection_oauth_credentials WHERE connection_id=$1',[id]);
  await store.query('UPDATE connection_oauth_credentials SET version=$2,ciphertext=$3 WHERE connection_id=$1',[id2,row.version,row.ciphertext]);
  await assert.rejects(vault.load(await f.service.repository.connection(id2)),/storage is unavailable/);
  f.service.close();const next=await persistentService(store,{oauth:{...oauth,clientId:'replacement'}});t.after(()=>next.service.close());
  assert.equal((await next.service.state()).connections.find(c=>c.id===id)?.status,'reconnect_required');assert.equal(next.observed.refreshes,0);
});
test('disconnect during vault decryption cannot resurrect access',async t=>{
  const store=await testStore(),f=await persistentService(store);const id=await f.connect();f.service.close();
  let release:()=>void=()=>{},started:()=>void=()=>{};
  const blocked=new Promise<void>(r=>{release=r}),enter=new Promise<void>(r=>{started=r});const cipher=testCipher();
  const next=await persistentService(store,{cipher:{...cipher,open:async(...args)=>{started();await blocked;return cipher.open(...args);}}});t.after(()=>next.service.close());
  const pending=next.service.check(id);const rejected=assert.rejects(pending,{code:'reconnect_required'});await enter;await next.service.disconnect(id);release();
  await rejected;
  assert.equal((await next.service.state()).connections[0].status,'not_connected');assert.equal((await store.query('SELECT * FROM connection_oauth_credentials')).length,0);
});
test('vault failure fails closed and never stores plaintext or marks access durable',async t=>{
  const store=await testStore();const cipher:VaultCipher={seal:async()=>{throw new Error(access)},open:async()=>{throw new Error(access)}};
  const f=await persistentService(store,{cipher});t.after(()=>f.service.close());
  await assert.rejects(f.connect(),e=>e instanceof Error && !e.message.includes(access));
  assert.equal((await store.query('SELECT * FROM connection_oauth_credentials')).length,0);
  assert.equal((await f.service.state()).connections[0].status,'reconnect_required');
});

test('disconnect during refresh prevents rotated credentials being saved or restored',async t=>{
  const store=await testStore();let now=1000;
  const f=await persistentService(store,{now:()=>now});const id=await f.connect();f.service.close();now+=3600001;
  let release:()=>void=()=>{},started:()=>void=()=>{};
  const blocked=new Promise<void>(r=>{release=r}),enter=new Promise<void>(r=>{started=r});
  const next=await persistentService(store,{now:()=>now,fetch:async()=>{started();await blocked;return Response.json({access_token:'rotated',refresh_token:'rotated-refresh',expires_in:3600,token_type:'Bearer',scope:'read'});}});t.after(()=>next.service.close());
  const pending=next.service.check(id), rejected=assert.rejects(pending,{code:'reconnect_required'});await enter;
  await next.service.disconnect(id);release();await rejected;
  assert.equal((await store.query('SELECT * FROM connection_oauth_credentials')).length,0);
  assert.equal((await next.service.state()).connections[0].status,'not_connected');
});
test('a consumed refresh survives a crash without replay even when connection metadata still says connected',async t=>{
  const store=await testStore(), f=await persistentService(store);const id=await f.connect();f.service.close();
  await store.query('UPDATE connection_oauth_credentials SET refreshing=true WHERE connection_id=$1',[id]);
  const next=await persistentService(store,{now:()=>4000000});t.after(()=>next.service.close());
  await assert.rejects(next.service.check(id),{code:'reconnect_required'});
  assert.equal(next.observed.refreshes,0);assert.equal((await next.service.state()).connections[0].status,'reconnect_required');
});

test('tenant credentials enforce RLS, fresh membership and restore quarantine',async t=>{
  const {migrateTenancy}=await import('../src/tenancy/schema.ts');
  const {provisionIdentity,revokeMembership,quarantineRestoredTenancy}=await import('../src/tenancy/admin.ts');
  const {TenancyStore}=await import('../src/tenancy/store.ts');
  const url=process.env.TEST_DATABASE_URL;if(!url)throw new Error('Set TEST_DATABASE_URL');
  const suffix=randomBytes(8).toString('hex'),schema='conn_tenant_'+suffix,role='conn_role_'+suffix,password=randomBytes(24).toString('hex');
  const admin=new pg.Client({connectionString:url});await admin.connect();let tenancy:InstanceType<typeof TenancyStore>|undefined;
  t.after(async()=>{await tenancy?.close();try{await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.query(`DROP OWNED BY ${role}`);await admin.query(`DROP ROLE ${role}`);}finally{await admin.end();}});
  const result=await admin.query<{sql:string}>("SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT',$1::text,$2::text) AS sql",[role,password]);await admin.query(result.rows[0].sql);
  await migrateTenancy(url,{schema,runtimeRole:role});
  const a=await provisionIdentity(url,{schema,issuer:'https://identity.example',subject:'alice'}),b=await provisionIdentity(url,{schema,issuer:'https://identity.example',subject:'bob'});
  const runtime=new URL(url);runtime.username=role;runtime.password=password;
  tenancy=await TenancyStore.open(runtime.href,{schema});const A=tenancy.scopedStore(a.workspaceId),B=tenancy.scopedStore(b.workspaceId);
  const f=await persistentService(A,{scope:a});t.after(()=>f.service.close());const id=await f.connect();f.service.close();
  assert.deepEqual(await B.query('SELECT ciphertext FROM connection_oauth_credentials WHERE connection_id=$1',[id]),[]);
  assert.deepEqual(await B.query('DELETE FROM connection_oauth_credentials WHERE connection_id=$1 RETURNING connection_id',[id]),[]);
  const next=await persistentService(A,{scope:a});t.after(()=>next.service.close());
  await assert.rejects(next.service.check(id,{...b,authorize:()=>B.assertMembership(b)}),{code:'forbidden'});
  await next.service.check(id,{...a,authorize:()=>A.assertMembership(a)});
  next.service.close();const revoked=await persistentService(A,{scope:a});t.after(()=>revoked.service.close());
  await revokeMembership(url,{schema,...a});await assert.rejects(revoked.service.check(id,{...a,authorize:()=>A.assertMembership(a)}),/denied/);
  assert.equal(revoked.observed.lists,0);revoked.service.close();await tenancy.close();tenancy=undefined;
  const db=await admin.query<{name:string}>('SELECT current_database() AS name');
  await quarantineRestoredTenancy(url,{schema,expectedDatabase:db.rows[0].name,operationId:randomUUID()});
  assert.equal((await admin.query(`SELECT * FROM ${schema}.connection_oauth_credentials`)).rowCount,0);
});

test('logout during initial vault save cancels authorization without retaining ciphertext',async t=>{
  const store=await testStore();let release:()=>void=()=>{},started:()=>void=()=>{};
  const blocked=new Promise<void>(r=>{release=r}),enter=new Promise<void>(r=>{started=r}),cipher=testCipher();
  const f=await persistentService(store,{cipher:{...cipher,seal:async(...args)=>{started();await blocked;return cipher.seal(...args);}}});t.after(()=>f.service.close());
  const pending=f.connect(),rejected=assert.rejects(pending,{code:'reconnect_required'});await enter;
  f.service.clearSession('browser');release();await rejected;
  assert.equal((await store.query('SELECT * FROM connection_oauth_credentials')).length,0);
});
