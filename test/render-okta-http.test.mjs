import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {testTenancy} from './tenancy-database.mjs';
import {createApp} from '../src/server.ts';
import {listen} from '../src/hosted.ts';

test('Render proxy identities keep employee data separate and deny missing, foreign, revoked and unprovisioned identities',async t=>{
  let app;t.after(()=>app?.close());
  const issuer='https://proxy-issuer.example',appUrl='https://bots.example';
  const {tenancy,scopes,revoke}=await testTenancy(t,{issuer});
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const subjects=new Map();
  function token(subject,patch={}){
    const now=Math.floor(Date.now()/1000),claims={iss:issuer,sub:subject+'@example.com',cid:'bots-client',iat:now,exp:now+3600,...patch};
    const input=[{alg:'RS256',kid:'fixture'},claims].map(v=>Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
    const value=input+'.'+sign('RSA-SHA256',Buffer.from(input),privateKey).toString('base64url');subjects.set(value,subject);return value;
  }
  const identityFetch=async(url,init)=>{
    const response=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
    if(String(url)===issuer+'/oauth2/v1/keys')return response({keys:[{...publicKey.export({format:'jwk'}),kid:'fixture',use:'sig',alg:'RS256'}]});
    assert.equal(String(url),issuer+'/oauth2/v1/userinfo');
    const value=new Headers(init.headers).get('Authorization').slice(7);
    return response({sub:subjects.get(value),email:'not-used-to-authorize@example.com'});
  };
  let base;
  const start=async()=>{
  app=await createApp({multiUser:true,renderOkta:{clientId:'bots-client'},appUrl,publicUrl:appUrl,bridgeSecret:'b'.repeat(40),secureCookies:true,seconds:600,port:0,executionEnabled:false},
    {identity:{fetch:identityFetch},dispatch:async()=>{throw new Error('No compute during sign-in');},terminate:async()=>{}},tenancy);
  await app.lab.reconcile();const port=await listen(app.server,0);base=`http://127.0.0.1:${port}`;
  };
  await start();
  const req=(path,bearer,body,headers={})=>fetch(base+path,{redirect:'manual',method:body===undefined?'GET':'POST',headers:{...(bearer?{'X-Forwarded-Access-Token':bearer}:{}),...(body===undefined?{}:{Origin:appUrl,'Content-Type':'application/json'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  assert.deepEqual(await(await req('/api/auth/config')).json(),{mode:'render-okta',configured:true});
  assert.equal((await req('/api/state',undefined,undefined,{'gap-auth':'alice@example.com'})).status,401);
  assert.equal((await req('/api/state',token('alice',{cid:'another-app'}))).status,401);
  const alice=token('alice'),bob=token('bob');
  const profile=await(await req('/api/auth/session',alice)).json();assert.equal(profile.workspaceId,scopes[0].workspaceId);
  const file=await(await req('/api/artifacts',alice,{name:'mine.txt',content:'ALICE_PRIVATE_FILE',mime:'text/plain'})).json();assert.ok(file.id);
  assert.equal((await req(`/api/artifacts/${file.id}/file`,bob)).status,400);
  assert.equal(await(await req(`/api/artifacts/${file.id}/file`,alice)).text(),'ALICE_PRIVATE_FILE');
  const bobState=await(await req('/api/state',bob)).text();assert(!bobState.includes('ALICE_PRIVATE_FILE'));assert(!bobState.includes(alice));
  const outsider=await req('/api/auth/session',token('unprovisioned'));assert.equal(outsider.status,403);assert.equal((await outsider.json()).code,'operator_denied');
  const deniedLogin=await req('/api/auth/login',token('unprovisioned'),{});assert.equal(deniedLogin.status,403);
  const expired=token('alice',{exp:1});assert.equal((await req('/api/state',expired)).status,401);
  const login=await req('/api/auth/login',expired,{});assert.equal(login.status,200);assert.equal((await login.json()).authorizationUrl,'/oauth2/sign_out?rd=%2F');
  await revoke(scopes[0]);assert.equal((await req('/api/state',alice)).status,403);assert.equal((await req('/api/state',bob)).status,200);
  const logout=await req('/api/auth/logout',bob,{});assert.equal(logout.status,200);assert.equal((await logout.json()).redirectUrl,'/oauth2/sign_out?rd=%2F');
  const signedOutCookie=logout.headers.get('set-cookie');
  assert.match(signedOutCookie,/^__Host-render-bots-signed-out=1;/);
  for(const attribute of ['Path=/','HttpOnly','SameSite=Lax','Secure','Max-Age=31536000'])assert.ok(signedOutCookie.includes(attribute));
  const browserHeaders={Cookie:signedOutCookie.split(';')[0]};
  assert.equal((await req('/api/state',bob)).status,401);
  // The proxy can silently issue a fresh token after logout. This browser must
  // remain signed out even though that token would otherwise be accepted.
  const refreshedBob=token('bob',{jti:'after-logout'});
  for(const path of ['/api/auth/session','/api/state'])assert.equal((await req(path,refreshedBob,undefined,browserHeaders)).status,401);
  assert.equal((await req('/api/state',refreshedBob)).status,200);
  await app.close();await start();
  assert.equal((await req('/api/auth/session',refreshedBob,undefined,browserHeaders)).status,401);
  const deniedReturn=await req('/api/auth/login',token('unprovisioned'),{},browserHeaders);
  assert.equal(deniedReturn.status,403);assert.equal(deniedReturn.headers.get('set-cookie'),null);
  const explicitLogin=await req('/api/auth/login',refreshedBob,{},browserHeaders);
  assert.equal(explicitLogin.status,200);
  assert.match(explicitLogin.headers.get('set-cookie'),/^__Host-render-bots-signed-out=;.*Max-Age=0/);
  assert.equal((await req('/api/auth/session',refreshedBob)).status,200);
});
