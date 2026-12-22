import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync,sign} from 'node:crypto';
import {testTenancy} from './tenancy-database.mjs';
import {createApp} from '../src/server.ts';
import {listen} from '../src/hosted.ts';
import {workspaceSecret,workspacePrefix} from '../src/tenancy/capability.ts';
import {hostedConfig} from '../src/hosted/config.ts';
import {once} from 'node:events';
import {WebSocket} from 'ws';

test('private workspace config has no shared-password fallback',()=>{
  const env={MULTI_USER:'true',DATABASE_URL:'postgres://db/bots',APP_URL:'https://bots.example',WORKFLOW_SLUG:'bots',BRIDGE_SECRET:'b'.repeat(40),OIDC_ISSUER:'https://identity.example',OIDC_CLIENT_ID:'bots'};
  assert.equal(hostedConfig(env).app.multiUser,true);
  assert.equal(hostedConfig(env).app.oidc.allowedSubject,undefined);
  assert.throws(()=>hostedConfig({...env,APP_PASSWORD:'a'.repeat(32)}),/forbids APP_PASSWORD/);
  for(const key of ['OIDC_ISSUER','OIDC_CLIENT_ID'])assert.throws(()=>hostedConfig({...env,[key]:''}),new RegExp(key));
});

test('HTTP separates users, workers, files, sessions and revoked jobs without launching compute',async t=>{
  let app;t.after(()=>app?.close());
  const {tenancy,scopes,stores,revoke}=await testTenancy(t);
  const [abots,bbots]=await Promise.all(stores.map(store=>store.bots()));
  const dispatches=[],terminated=[];
  const issuer='https://identity.example',appUrl='https://bots.example',bridgeSecret='bridge-root-fixture-'.repeat(3);
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});let nonce,subject;
  const fetchIdentity=async url=>{
    const response=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
    if(String(url).endsWith('/.well-known/openid-configuration'))return response({issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',jwks_uri:issuer+'/jwks',response_types_supported:['code'],subject_types_supported:['public'],id_token_signing_alg_values_supported:['RS256'],token_endpoint_auth_methods_supported:['none'],code_challenge_methods_supported:['S256']});
    if(String(url).endsWith('/jwks'))return response({keys:[{...publicKey.export({format:'jwk'}),kid:'test',use:'sig',alg:'RS256'}]});
    if(String(url).endsWith('/token')){const now=Math.floor(Date.now()/1000),input=[{alg:'RS256',kid:'test'},{iss:issuer,aud:'bots',sub:subject,nonce,iat:now,exp:now+3600}].map(v=>Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');return response({token_type:'Bearer',access_token:'identity-secret-canary',id_token:input+'.'+sign('RSA-SHA256',Buffer.from(input),privateKey).toString('base64url')});}
    throw new Error('Unexpected identity request');
  };
  app=await createApp({multiUser:true,appUrl,publicUrl:appUrl,bridgeSecret,secureCookies:true,port:0,seconds:600,agentConfigured:true,oidc:{issuer,clientId:'bots',redirectUri:appUrl+'/api/auth/callback'}},
    {identity:{fetch:fetchIdentity},dispatch:async(...args)=>{dispatches.push(args);return randomUUID();},terminate:async id=>{terminated.push(id);}},tenancy);
  await app.lab.reconcile();const port=await listen(app.server,0),base=`http://127.0.0.1:${port}`;
  const req=(path,cookie,body,headers={})=>fetch(base+path,{redirect:'manual',method:body===undefined?'GET':'POST',headers:{Cookie:cookie||'',...(body===undefined?{}:{Origin:appUrl,'Content-Type':'application/json'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  async function login(name){
    const begin=await req('/api/auth/login','',{}),url=new URL((await begin.json()).authorizationUrl);nonce=url.searchParams.get('nonce');subject=name;
    const callback=await req('/api/auth/callback?code=fixture&state='+url.searchParams.get('state'),begin.headers.getSetCookie()[0].split(';')[0]);
    assert.equal(callback.headers.get('location'),'/');return callback.headers.getSetCookie().find(v=>v.startsWith('__Host-render_bots_oidc=')).split(';')[0];
  }
  assert.equal((await req('/login','',{password:'shared'})).status,403);
  assert.equal((await req('/api/auth/session')).status,401);
  const alice=await login('alice'),bob=await login('bob');
  assert.equal(dispatches.length,0,'sign-in allocates no compute');
  assert.deepEqual(await(await req('/api/auth/session',alice)).json(),{user:{id:scopes[0].userId,label:'alice'},workspaceId:scopes[0].workspaceId,authorizationVersion:1});
  const artifact=await(await req('/api/artifacts',alice,{name:'private.txt',content:'ALICE_PRIVATE_CANARY',mime:'text/plain'})).json();assert.ok(artifact.id);
  assert.equal((await req(`/api/artifacts/${artifact.id}`,bob)).status,400);
  assert.equal((await req(`/api/artifacts/${artifact.id}/file`,bob)).status,400);
  assert.equal(await(await req(`/api/artifacts/${artifact.id}/file`,alice)).text(),'ALICE_PRIVATE_CANARY');
  const oldSession=encodeURIComponent(JSON.stringify([scopes[0].userId,scopes[0].workspaceId,1]));
  assert.equal((await req('/api/artifacts',bob,{name:'wrong.txt',content:'MUST_NOT_UPLOAD',mime:'text/plain'},{'X-Render-Bots-Session':oldSession})).status,401);
  const bobState=await(await req('/api/state',bob,undefined,{'X-Workspace-Id':scopes[0].workspaceId})).json();assert.equal(bobState.artifacts.length,0);
  assert.doesNotMatch(JSON.stringify(bobState),/ALICE_PRIVATE_CANARY|identity-secret-canary/);
  assert.equal((await req(`/api/bots/${abots[0].id}/settings`,bob,{name:'stolen'})).status,400);
  const task=await(await req(`/api/bots/${abots[0].id}/tasks`,alice,{prompt:'Respond in chat',requestId:'same-id'})).json();
  const bobTask=await(await req(`/api/bots/${bbots[0].id}/tasks`,bob,{prompt:'Bob chat',requestId:'same-id'})).json();assert.notEqual(task.id,bobTask.id);
  const a=app.apps.get(scopes[0].workspaceId),b=app.apps.get(scopes[1].workspaceId);
  await a.lab.pump(abots[0].id);const dispatched=await stores[0].task(task.id);
  assert.deepEqual(dispatches.find(args=>args[1]===task.id).at(-1),scopes[0]);
  assert.equal((await stores[0].desktops()).length,0,'chat dispatch does not allocate a sandbox');
  const workerPath=workspacePrefix(scopes[0])+`/internal/tasks/${task.id}/claim`,input={attemptId:dispatched.attemptId,executionId:randomUUID()};
  assert.equal((await req(workerPath,'',input,{Authorization:'Bearer '+bridgeSecret})).status,401);
  assert.equal((await req(workerPath,'',input,{Authorization:'Bearer '+workspaceSecret(bridgeSecret,scopes[1])})).status,401);
  assert.equal((await req(workerPath,'',input,{Authorization:'Bearer '+workspaceSecret(bridgeSecret,scopes[0])})).status,200);
  assert.equal((await req(workspacePrefix(scopes[1])+`/internal/tasks/${task.id}/context`,'',input,{Authorization:'Bearer '+workspaceSecret(bridgeSecret,scopes[1])})).status,400);
  const fourth=await stores[0].createBot({name:'Fourth'},'fourth-bot');
  const workerBots=abots.slice(0,3);
  for(const bot of [...workerBots.slice(1),fourth])await a.lab.submit(bot.id,'Queued within this Bot Hub',{requestId:bot.id});
  await Promise.all([...workerBots.slice(1),fourth].map(bot=>a.lab.pump(bot.id)));
  assert.equal((await stores[0].tasks()).filter(t=>['dispatching','running'].includes(t.status)).length,3);
  assert.equal((await stores[0].tasks()).filter(t=>t.status==='queued').length,1);
  await b.lab.pump(bbots[0].id);assert.equal((await stores[1].task(bobTask.id)).status,'dispatching');
  for(const bot of workerBots)await a.lab.start(bot.id);
  await assert.rejects(a.lab.start(fourth.id),/3 active sandboxes/);
  for(const bot of abots.slice(3))assert.equal((await stores[0].tasks(bot.id)).length,0,'unused starters remain idle');
  assert.equal((await stores[0].desktops()).length,3,'unused starters allocate no sandbox');
  assert.equal((await stores[1].desktops()).length,0);
  // Revocation fences effects immediately; the sweep also releases resources.
  const sandbox=await a.lab.start(abots[1].id);sandbox.sandboxId='sbx-fixture';await stores[0].saveDesktop(sandbox);
  a.lab.ready(sandbox,Buffer.from([255,216]));
  const sockets=[];
  t.after(()=>{for(const socket of sockets)socket.terminate();});
  const open=async(path,headers,protocols=['binary'])=>{
    const socket=new WebSocket(`ws://127.0.0.1:${port}${path}`,protocols,{headers});sockets.push(socket);socket.on('error',()=>{});await once(socket,'open');return socket;
  };
  // Guest routing cannot use another tenant's namespace, even with a real token.
  await assert.rejects(open(workspacePrefix(scopes[1])+`/bridge/${sandbox.id}/vnc`,{Authorization:`Bearer ${sandbox.token}`}),/403/);
  const guest=await open(workspacePrefix(scopes[0])+`/bridge/${sandbox.id}/vnc`,{Authorization:`Bearer ${sandbox.token}`});
  const ticket=await(await req(`/api/desktops/${sandbox.id}/connect`,alice,{epoch:sandbox.epoch})).json();assert.ok(ticket.ticket);
  assert.equal((await req(`/api/desktops/${sandbox.id}/connect`,bob,{epoch:sandbox.epoch})).status,400);
  await assert.rejects(open(`/api/desktops/${sandbox.id}/vnc`,{Cookie:bob,Origin:appUrl},['binary',`ticket.${ticket.ticket}`]),/403/);
  const admission=once(guest,'message');
  const viewer=await open(`/api/desktops/${sandbox.id}/vnc`,{Cookie:alice,Origin:appUrl},['binary',`ticket.${ticket.ticket}`]);await admission;
  const frame=once(viewer,'message');guest.send(Buffer.from('ALICE_DESKTOP'));assert.equal((await frame)[0].toString(),'ALICE_DESKTOP');
  const desktopClosed=once(viewer,'close');
  await revoke(scopes[0]);
  await desktopClosed;
  await assert.rejects(a.lab.taskEvent(task.id,{...input,kind:'text',text:'must not persist'}),/denied/);
  assert.equal((await req('/api/state',alice)).status,401);
  // Awaiting stream closure can let the revocation sweep remove the workspace
  // entirely (401); a still-present revoked workspace rejects membership (403).
  assert.ok([401,403].includes((await req(workerPath,'',input,{Authorization:'Bearer '+workspaceSecret(bridgeSecret,scopes[0])})).status));
  assert.equal((await req('/api/state',bob)).status,200);
  await a.close();assert.ok(terminated.includes('sbx-fixture'));assert.equal((await stores[0].task(task.id)).status,'cancelled');
  assert.equal(b.lab.closing,false);
  assert.equal((await req('/api/auth/logout',bob,{})).status,200);
  assert.equal((await req('/api/state',bob)).status,401);
});
