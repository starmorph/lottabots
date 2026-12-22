import test from 'node:test';
import assert from 'node:assert/strict';
import { testTenancy } from './helpers/model-database.ts';
import {issueTeamKey,teamIdentity} from '../src/identity/team-key.ts';
import { assignCompanyMembership } from '../src/tenancy/companies.ts';
import { createApp } from '../src/server.ts';
import { listen } from '../src/hosted.ts';
import { defaultPolicy } from '../src/multiplayer/policy.ts';
import { isRecord } from '../shared/contracts/validation.ts';
import type { RuntimeHandle } from '../src/runtime-types.ts';

const origin='https://bots.example';
async function json(response: Response, status=200): Promise<Record<string,unknown>> {
  const value:unknown=await response.json();
  assert.equal(response.status,status,JSON.stringify(value));
  assert.ok(isRecord(value));
  return value;
}

test('tenant dispatcher authorizes company conversations without opening personal owner endpoints', async t => {
  let app:RuntimeHandle|undefined;
  t.after(()=>app?.close());
  const f=await testTenancy(t);
  for(const scope of [f.a,f.b]) await assignCompanyMembership(f.adminUrl,{schema:f.schema,...scope,companyId:'acme',companyName:'Acme'});
  const source=await f.A.createBot({name:'Alice assistant',instructions:'ALICE_PRIVATE_SETUP'},'alice-shared');
  await f.A.chat(source.id,'user','ALICE_PRIVATE_CHAT');
  const privateArtifact=await f.A.saveArtifact({name:'private.txt',content:'ALICE_PRIVATE_ARTIFACT',botId:source.id});
  const dispatches:string[]=[];
  app=await createApp({multiUser:true,teamKeys:true,appUrl:origin,publicUrl:origin,bridgeSecret:'b'.repeat(40),seconds:600,agentConfigured:true,port:0},
    {dispatch:async(name)=>{dispatches.push(name);return 'mock-run';},terminate:async()=>{}},f.tenancy);
  const base=`http://127.0.0.1:${await listen(app.server,0)}`;

  async function login(scope:typeof f.a) {
    const password=issueTeamKey(), identity=teamIdentity(password);
    await f.admin.query(`UPDATE ${f.schema}.tenant_identities SET issuer=$1,subject=$2 WHERE user_id=$3`,[identity.issuer,identity.subject,scope.userId]);
    const response=await fetch(base+'/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({password})});
    assert.equal(response.status,200);
    const cookie=response.headers.get('set-cookie')?.split(';')[0];assert.ok(cookie);return cookie;
  }
  const alice=await login(f.a),bob=await login(f.b);
  const request=(path:string,cookie:string,body?:unknown,headers:Record<string,string>={})=>fetch(base+path,{method:body===undefined?'GET':'POST',headers:{Cookie:cookie,...(body===undefined?{}:{Origin:origin,'Content-Type':'application/json'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  assert.equal((await fetch(base+'/api/multiplayer')).status,401);
  assert.equal((await fetch(base+'/api/multiplayer',{headers:{Cookie:'invalid'}})).status,401,'invalid cookies cannot authenticate');
  const initial=await json(await request(`/api/multiplayer/bots/${source.id}`,alice));
  assert.ok(isRecord(initial.bot));
  await json(await request(`/api/multiplayer/bots/${source.id}/policy`,alice,{expectedRevision:initial.bot.policyRevision,policy:{...defaultPolicy(),visibility:'company',access:'request',sharedInstructions:'Shared support instructions'}}));
  const directory=await json(await request('/api/multiplayer/directory?query=Alice',bob));
  assert.ok(Array.isArray(directory.bots));assert.equal(directory.bots.length,1);
  assert.doesNotMatch(JSON.stringify(directory),/ALICE_PRIVATE/);
  assert.equal((await request(`/api/multiplayer/bots/${source.id}`,bob)).status,404);
  assert.equal((await request(`/api/bots/${source.id}/settings`,bob,{name:'Hijack'})).status,400);
  assert.equal((await request(`/api/artifacts/${privateArtifact.id}/file`,bob)).status,400);
  const guest=await json(await request(`/api/multiplayer/bots/${source.id}/threads`,bob,{requestId:'request-1',prompt:'Please help Bob'}),201);
  assert.equal(guest.status,'pending');assert.ok(typeof guest.id==='string');
  assert.deepEqual(guest.tasks,[]);
  assert.doesNotMatch(JSON.stringify(guest),/ALICE_PRIVATE/);
  const repeat=await json(await request(`/api/multiplayer/bots/${source.id}/threads`,bob,{requestId:'request-1',prompt:'Please help Bob'}),201);
  assert.equal(repeat.id,guest.id);
  const ownerView=await json(await request(`/api/multiplayer/threads/${guest.id}`,alice));
  assert.match(JSON.stringify(ownerView),/Please help Bob/);
  assert.equal(ownerView.ownerCanView,true);
  const ownerState=await json(await request('/api/multiplayer',alice));
  assert.ok(Array.isArray(ownerState.threads));assert.ok(ownerState.threads.some(thread=>isRecord(thread)&&thread.id===guest.id));
  const approved=await json(await request(`/api/multiplayer/threads/${guest.id}/review`,alice,{requestId:'approve-1',action:'approve'}));
  assert.equal(approved.status,'open');assert.ok(Array.isArray(approved.tasks));assert.equal(approved.tasks.length,1);
  const ordinary=await json(await request('/api/state',alice));
  assert.doesNotMatch(JSON.stringify(ordinary),/Please help Bob/,'shared execution stays out of the personal sidebar state');
  const sibling=await json(await request(`/api/multiplayer/bots/${source.id}/threads`,alice,{requestId:'owner-conversation',prompt:'OWNER OTHER CONVERSATION'}),201);
  assert.ok(typeof sibling.id==='string');
  assert.equal((await request(`/api/multiplayer/threads/${sibling.id}`,bob)).status,404);
  const privateOwnerState=await json(await request('/api/state',bob));
  assert.doesNotMatch(JSON.stringify(privateOwnerState),/ALICE_PRIVATE|OWNER OTHER CONVERSATION/);
  const forgedSession=encodeURIComponent(JSON.stringify([f.a.userId,f.a.workspaceId,f.a.authorizationVersion]));
  assert.equal((await request('/api/multiplayer',bob,undefined,{'X-Render-Bots-Session':forgedSession})).status,401);
  assert.equal((await request(`/api/multiplayer/bots/${source.id}/threads`,bob,{requestId:'csrf',prompt:'blocked'},{Origin:'https://elsewhere.example'})).status,403);
  const executions=(await f.A.bots()).filter(bot=>bot.multiplayerExecution);
  assert.equal(executions.length,2);
  assert.ok((await f.A.tasks()).every(task=>['queued','dispatching'].includes(task.status)));
  assert.equal((await f.A.desktops()).length,0);
  assert.ok(dispatches.every(name=>name==='run-bot'),'no live sandbox allocations or worker execution');
});
