import {installProxyFixture} from './helpers/proxy-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
import {testTenancy} from './helpers/model-database.ts';
import {createApp} from '../src/server.ts';
import {listen} from '../src/hosted.ts';
import {revokeMembership} from '../src/tenancy/admin.ts';
import {record} from '../shared/contracts/validation.ts';
import {migrateTenancy} from '../src/tenancy/schema.ts';
import {TenancyStore} from '../src/tenancy/store.ts';
import {BOT_DEFAULTS} from '../src/store.ts';

test('verified first Okta login creates isolated starter bots without compute; retries and revocation preserve ownership',async t=>{
  let app: Awaited<ReturnType<typeof createApp>> | undefined; t.after(()=>app?.close());
  const f=await testTenancy(t),issuer='https://proxy-issuer.example',origin='https://bots.example';
  await installProxyFixture(f.admin,f.schema,f.role);
  const keys=await generateKeyPair('RS256'),jwk={...await exportJWK(keys.publicKey),kid:'onboard'};
  const subjects=new Map<string,string>();
  async function token(subject:string,client='bots-client') {
    const value=await new SignJWT({iss:issuer,sub:'same-email@example.com',cid:client})
      .setProtectedHeader({alg:'RS256',kid:'onboard'}).setIssuedAt().setExpirationTime('1h').sign(keys.privateKey);
    subjects.set(value,subject); return value;
  }
  // Different JWTs remain bound to userinfo's immutable subject, never an email.
  let serial=0;
  async function uniqueToken(subject:string,client='bots-client') {
    const value=await new SignJWT({iss:issuer,sub:'same-email@example.com',cid:client,jti:String(serial++)})
      .setProtectedHeader({alg:'RS256',kid:'onboard'}).setIssuedAt().setExpirationTime('1h').sign(keys.privateKey);
    subjects.set(value,subject); return value;
  }
  app=await createApp({multiUser:true,renderOkta:{clientId:'bots-client',selfService:true},appUrl:origin,publicUrl:origin,bridgeSecret:'b'.repeat(40),seconds:600,agentConfigured:false,executionEnabled:false,port:0},
    {dispatch:async()=>{throw new Error('Sign-in cannot allocate compute');},terminate:async()=>{},identity:{fetch:async(url,init)=>{
      if(String(url).endsWith('/keys'))return Response.json({keys:[jwk]});
      assert.equal(String(url),issuer+'/oauth2/v1/userinfo');
      return Response.json({sub:subjects.get(new Headers(init?.headers).get('authorization')?.slice(7)||''),name:'Alex',email:'same-email@example.com'});
    }}},f.tenancy);
  await app.lab.reconcile();
  const base=`http://127.0.0.1:${await listen(app.server,0)}`;
  const request=(path:string,bearer?:string)=>fetch(base+path,{headers:bearer?{'X-Forwarded-Access-Token':bearer}:{}});
  const count=async()=>(await f.admin.query(`SELECT count(*)::int n FROM ${f.schema}.tenant_identities`)).rows[0].n;
  assert.equal((await request('/api/state')).status,401);
  assert.equal((await request('/api/state',await token('wrong','another-app'))).status,401);
  assert.equal((await request('/api/state','forged.token.value')).status,401);
  assert.equal(await count(),2);
  const alice=await uniqueToken('00u-new-alice'),bob=await uniqueToken('00u-new-bob');
  const profiles=await Promise.all(Array.from({length:6},async()=>{
    const r=await request('/api/auth/session',alice);assert.equal(r.status,200);return record(await r.json());
  }));
  assert(profiles.every(p=>p.workspaceId===profiles[0].workspaceId));
  assert.equal(record(profiles[0].user).label,'Alex');
  const scope=await f.tenancy.resolveIdentity({issuer,subject:'00u-new-alice'});
  assert.notEqual(scope.workspaceId,f.a.workspaceId);
  const provision=t.mock.method(f.tenancy,'onboardOktaIdentity');
  const revalidate=t.mock.method(f.tenancy,'resolveActiveSession');
  const stateResponse=await request('/api/state',alice);assert.equal(stateResponse.status,200);
  const state=record(await stateResponse.json());assert.ok(Array.isArray(state.bots));assert.deepEqual(state.bots.map(bot=>record(bot).name),BOT_DEFAULTS.map(bot=>bot.name));
  assert.equal(provision.mock.callCount(),0,'an existing token never runs starter setup again');
  assert.ok(revalidate.mock.callCount()>0,'returning tokens still resolve current membership');
  const bobResponse=await request('/api/auth/session',bob);assert.equal(bobResponse.status,200);
  const bobProfile=record(await bobResponse.json());assert.notEqual(bobProfile.workspaceId,scope.workspaceId);
  const counts=await f.admin.query(`SELECT (SELECT count(*)::int FROM ${f.schema}.tasks) tasks,(SELECT count(*)::int FROM ${f.schema}.desktops) desktops`);
  assert.deepEqual(counts.rows[0],{tasks:0,desktops:0});
  await revokeMembership(f.adminUrl,{schema:f.schema,...scope});
  assert.equal((await request('/api/auth/session',alice)).status,403,'revocation invalidates warmed sessions');
  assert.equal((await request('/api/auth/session',await uniqueToken('00u-new-alice'))).status,403);
  assert.equal(await count(),4);
  assert.equal((await request('/api/auth/session',bob)).status,200);
});

test('database onboarding serializes concurrent first logins and grants no control-table writes or cross-user claims',async t=>{
  const f=await testTenancy(t);
  await installProxyFixture(f.admin,f.schema,f.role);
  const clients=Array.from({length:4},()=>new pg.Client({connectionString:f.runtimeUrl,options:`-c search_path=${f.schema},pg_catalog`}));
  await Promise.all(clients.map(c=>c.connect()));t.after(()=>Promise.all(clients.map(c=>c.end())));
  const results=await Promise.all(clients.map(c=>c.query('SELECT * FROM onboard_render_okta($1,$2)',['concurrent-subject','User'])));
  assert(results.every(r=>r.rows[0].workspaceId===results[0].rows[0].workspaceId));
  assert.equal((await f.admin.query(`SELECT count(*)::int n FROM ${f.schema}.tenant_identities WHERE subject='concurrent-subject'`)).rows[0].n,1);
  await assert.rejects(clients[0].query("UPDATE tenant_memberships SET active=true"),{code:'42501'});
  await assert.rejects(clients[0].query("INSERT INTO tenant_identities VALUES('https://proxy-issuer.example','steal',$1)",[f.a.userId]),{code:'42501'});
  await assert.rejects(f.tenancy.onboardOktaIdentity({issuer:'https://evil.example',subject:'x'}));
  const grants=await f.admin.query(`SELECT EXISTS(SELECT 1 FROM pg_proc p,aclexplode(p.proacl) a WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE') allowed`,[`${f.schema}.onboard_render_okta(text,text)`]);
  assert.equal(grants.rows[0].allowed,false);
  // A transaction failure cannot leave an identity without its workspace.
  await clients[0].query('BEGIN');await clients[0].query('SELECT * FROM onboard_render_okta($1,$2)',['rolled-back','User']);await clients[0].query('ROLLBACK');
  assert.equal((await f.admin.query(`SELECT count(*)::int n FROM ${f.schema}.tenant_identities WHERE subject='rolled-back'`)).rows[0].n,0);
  await f.tenancy.close();
  await f.admin.query(`DROP FUNCTION ${f.schema}.onboard_render_okta(text,text); UPDATE ${f.schema}.tenant_schema SET version=12`);
  await assert.rejects(TenancyStore.open(f.runtimeUrl,{schema:f.schema}),/explicit migration/);
  await migrateTenancy(f.adminUrl,{schema:f.schema,runtimeRole:f.role});
  await installProxyFixture(f.admin,f.schema,f.role);
  const reopened=await TenancyStore.open(f.runtimeUrl,{schema:f.schema});t.after(()=>reopened.close());
  assert.deepEqual(await reopened.onboardOktaIdentity({issuer:'https://proxy-issuer.example',subject:'concurrent-subject'}),results[0].rows[0]);
});
