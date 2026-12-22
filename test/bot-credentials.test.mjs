import {encryptSubmission} from '../web/lib/encrypt-submission.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {testStore} from './database.mjs';
import {testTenancy} from './tenancy-database.mjs';
import {CredentialClient} from '../src/credentials/client.ts';
import {BotCredentials} from '../src/credentials/service.ts';
import {resolveCredentialAllocation,assertUncredentialedGroup} from '../src/credentials/allocation.ts';
import {createApp} from '../src/server.ts';
import {metadata,secret} from '../src/credentials/validation.ts';

const owner='tea-'+ 'a'.repeat(20), canary='private-test-secret-DO-NOT-PERSIST';
const config={id:'github',domain:'api.github.com',enabled:true,methods:['GET'],paths:['/user'],injection:{type:'header',name:'Authorization',template:'Bearer ${SECRET}'}};
function fakeRender(){
 const groups=new Map(),credentials=new Map(),writes=[];let n=1,lose=false,deny=false,gate;
 const baseline={id:'sbg-'+String(n++).padStart(20,'0'),name:'Default',ownerId:owner,isDefault:true};groups.set(baseline.id,baseline);credentials.set(baseline.id,new Map());
 const client=new CredentialClient({workspaceId:owner,token:'test-render-control-key',fetch:async(url,init)=>{
  assert.equal(init.redirect,'error');assert.equal(init.headers.Authorization,'Bearer test-render-control-key');
  const path=new URL(url).pathname.replace('/v1','');const method=init.method;
  if(method==='GET'&&path==='/sandbox-groups')return Response.json([...groups.values()].map(sandboxGroup=>({sandboxGroup,cursor:sandboxGroup.id})));
  if(method==='POST'&&path==='/sandbox-groups'){
   const input=JSON.parse(init.body),group={id:'sbg-'+String(n++).padStart(20,'0'),...input,isDefault:false};groups.set(group.id,group);credentials.set(group.id,new Map());writes.push({method,path});
   if(lose)throw new Error(canary);return Response.json(group,{status:201});
  }
  const match=/^\/sandbox-groups\/(sbg-[a-z0-9]+)(?:\/credentials(?:\/([^/]+))?)?$/.exec(path);assert.ok(match,path);
  const [,id,key]=match,group=groups.get(id);if(!group)return Response.json({message:canary},{status:404});
  if(!path.includes('/credentials'))return Response.json(group);
  if(deny)return Response.json({message:canary},{status:404});
  if(method==='GET')return Response.json([...credentials.get(id).values()].map(({value,...metadata})=>({...metadata,unrecognizedSecretEcho:value})));
  writes.push({method,path});if(gate)await gate;
  if(method==='DELETE')credentials.get(id).delete(key);
  else {const input=JSON.parse(init.body),name=key||input.id;credentials.get(id).set(name,{...credentials.get(id).get(name),...input,id:name});}
  if(lose)throw new Error(canary);
  return method==='DELETE'?new Response(null,{status:202}):Response.json({...config,value:canary},{status:method==='POST'?201:200});
 }});
 return {client,groups,credentials,writes,baseline,setLose:v=>lose=v,setDeny:v=>deny=v,setGate:v=>gate=v};
}
const service=(store,f,options={})=>new BotCredentials(store,{client:()=>f.client,authorize:async()=>{},assertStopped:()=>{},...options});
const setup=(s,bot='scout')=>s.operate(bot,'setup',{source:'base',requestId:randomUUID()});
const change=(s,bot='scout',action='create',extras={})=>s.operate(bot,action,{requestId:randomUUID(),credential:config,value:canary,...extras});

test('per-bot groups, private allocation, metadata-only storage and duplicate request fencing',async()=>{
 const store=await testStore(),f=fakeRender(),s=service(store,f);
 const a=await setup(s),b=await setup(s,'maker');assert.notEqual(a.groupId,b.groupId);assert.notEqual(a.groupId,f.baseline.id);
 const requestId=randomUUID();await change(s,'scout','create',{requestId});
 assert.equal((await s.state('scout')).credentials.length,1);assert.deepEqual((await s.state('maker')).credentials,[]);
 assert.equal(f.credentials.get(a.groupId).get('github').value,canary);
 const serialized=JSON.stringify(await store.query("SELECT json FROM bot_sandbox_bindings UNION ALL SELECT json FROM bot_credential_operations UNION ALL SELECT json FROM events UNION ALL SELECT json FROM chats"));assert.ok(!serialized.includes(canary));
 assert.ok(!JSON.stringify(await s.state('scout')).includes(canary));assert.ok(!JSON.stringify(await s.agentAccess('scout')).includes(canary));
 const count=f.writes.length;await assert.rejects(change(s,'scout','update',{requestId}),/already submitted/);assert.equal(f.writes.length,count);
 const allocation=await s.allocation('scout');const resolved=await resolveCredentialAllocation({getGroup:async id=>f.groups.get(id)},allocation,owner);assert.equal(resolved.create.sandboxGroupId,a.groupId);
 await assert.rejects(resolveCredentialAllocation({getGroup:async()=>f.groups.get(b.groupId)},allocation,owner),/does not match/);
 f.groups.get(a.groupId).isDefault=true;await assert.rejects(resolveCredentialAllocation({getGroup:async id=>f.groups.get(id)},allocation,owner),/does not match/);
 await assert.rejects(assertUncredentialedGroup({listGroups:async()=>[{sandboxGroup:f.groups.get(a.groupId)}]}),/shared sandbox source/);
});

test('unknown mutations survive restart, block allocation, and are reconciled without replay',async()=>{
 const store=await testStore(),f=fakeRender(),s=service(store,f);await setup(s);f.setLose(true);
 await assert.rejects(change(s),e=>e.code==='outcome_unknown'&&!e.message.includes(canary));
 const restarted=service(store,f);await assert.rejects(restarted.allocation('scout'),/Review/);
 const count=f.writes.length;await assert.rejects(change(restarted,'scout','update'),/needs review/);assert.equal(f.writes.length,count);
 f.setLose(false);await restarted.operate('scout','reconcile',{reviewed:true});assert.equal(f.writes.length,count);assert.ok(await restarted.allocation('scout'));
});

test('uncertain group create is reconciled by unique allocation name, never recreated',async()=>{
 const store=await testStore(),f=fakeRender(),s=service(store,f);f.setLose(true);
 await assert.rejects(setup(s),/may have accepted/);assert.equal(f.groups.size,2);
 await assert.rejects(setup(s),/already has/);assert.equal(f.groups.size,2);
 f.setLose(false);await service(store,f).operate('scout','reconcile',{reviewed:true});assert.equal(f.groups.size,2);assert.ok(await s.allocation('scout'));
});

test('disabled feature, live workspace, pending request, and changed ownership fail closed',async()=>{
 const store=await testStore(),f=fakeRender();let running=false;const s=service(store,f,{assertStopped:()=>{if(running)throw new Error('Stop sandbox');}});
 f.setDeny(true);await assert.rejects(setup(s),/workspace flag/);assert.equal(f.writes.length,0);f.setDeny(false);
 running=true;await assert.rejects(setup(s),/Stop sandbox/);running=false;await setup(s);
 let release;f.setGate(new Promise(r=>release=r));const pending=change(s);
 while(f.writes.length<2)await new Promise(r=>setTimeout(r,2));
 await assert.rejects(s.allocation('scout'),/Review/);await assert.rejects(s.operate('scout','reconcile',{reviewed:true}),/already running/);
 release();await pending;f.setGate(null);
 const state=await s.state('scout');f.groups.get(state.groupId).ownerId='tea-'+ 'b'.repeat(20);
 await assert.rejects(change(s,'scout','update'),/does not belong/);
});

test('strict restrictions reject URL tricks and secret-bearing templates',()=>{
 for(const domain of ['localhost','127.0.0.1','api.github.com:443','*.github.com','https://api.github.com','api.github.com/internal'])assert.throws(()=>metadata({...config,domain}));
 for(const paths of [['/user?token=x'],['/repos/*'],['/%2e%2e/x'],['/a/../b']])assert.throws(()=>metadata({...config,paths}));
 assert.throws(()=>metadata({...config,injection:{type:'header',name:'Host'}}));assert.throws(()=>metadata({...config,injection:{...config.injection,template:canary}}));assert.throws(()=>secret('x\nAuthorization: injected'));
});

test('actual tenant RLS prevents cross-user binding reads and duplicate group assignments',async t=>{
 const f=await testTenancy(t),remote=fakeRender();
 const alice=await f.A.createBot({name:'Alice',instructions:'',color:'green'},'alice-bot'),bob=await f.B.createBot({name:'Bob',instructions:'',color:'green'},'bob-bot');
 const a=service(f.A,remote,{authorize:()=>f.A.assertMembership(f.a)}),b=service(f.B,remote,{authorize:()=>f.B.assertMembership(f.b)});
 await setup(a,alice.id);await setup(b,bob.id);
 assert.deepEqual(await f.B.query('SELECT json FROM bot_sandbox_bindings WHERE bot_id=$1',[alice.id]),[]);
 await assert.rejects(b.state(alice.id),/not found/);
 const binding=await a.binding(alice.id);await assert.rejects(f.B.query('UPDATE bot_sandbox_bindings SET json=$2 WHERE bot_id=$1',[bob.id,{...binding,botId:bob.id}]),/Workspace data operation failed/);
 await f.revoke(f.a);await assert.rejects(a.state(alice.id),/denied/);
});

test('operator HTTP authentication, CSRF, size bounds, and write-only response',async t=>{
 const store=await testStore(),f=fakeRender();const config={port:0,password:'long-test-password',bridgeSecret:'b'.repeat(40),publicUrl:'https://app.example',agentConfigured:true,seconds:600};
 const app=await createApp(config,{dispatch:async()=> 'run',terminate:async()=>{},credentialClient:()=>f.client},store);app.server.listen(0,'127.0.0.1');await once(app.server,'listening');config.port=app.server.address().port;
 t.after(()=>app.close());const base=`http://127.0.0.1:${config.port}`;let cookie='';
 const request=(path,body,origin=base)=>fetch(base+path,{method:body===undefined?'GET':'POST',headers:{Cookie:cookie,...(body===undefined?{}:{Origin:origin,'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
 const path='/api/bots/scout/credentials';assert.equal((await request(path)).status,401);
 const login=await request('/login',{password:config.password});cookie=login.headers.get('set-cookie').split(';')[0];
 assert.equal((await request(path+'/setup',{source:'base',requestId:randomUUID()},'https://evil.example')).status,403);
 assert.equal((await request(path+'/setup',{source:'base',requestId:randomUUID()})).status,200);
 const create={credential:configCredential(),requestId:randomUUID()};
 assert.equal((await request(path+'/create',{...create,value:canary})).status,400);
 const challenge=await request(path+'/challenge',{...create,action:'create'});
 assert.equal(challenge.headers.get('cache-control'),'no-store');
 const encrypted=await encryptSubmission(canary,await challenge.json(),'bot-secret+jwe');
 const saved=await request(path+'/create',{...create,encrypted});assert.equal(saved.status,200);assert.ok(!(await saved.text()).includes(canary));
 const update={credential:configCredential(),requestId:randomUUID()};
 const second=await request(path+'/challenge',{...update,action:'update'});
 const replacement=await encryptSubmission(canary,await second.json(),'bot-secret+jwe');
 assert.equal((await request(path+'/update',{...update,encrypted:replacement})).status,200);
 assert.equal((await request(path+'/update',{...update,requestId:randomUUID()})).status,200);
 const oversized=await request(path+'/create',{value:canary.repeat(2000)});assert.equal(oversized.status,400);assert.ok(!(await oversized.text()).includes(canary));
 assert.equal((await request('/api/bots/maker/credentials')).status,200);assert.equal((await request('/api/bots/missing/credentials')).status,400);
 function configCredential(){return {id:'github',domain:'api.github.com',enabled:true,methods:['GET'],paths:['/user'],injection:{type:'header',name:'Authorization'}}}
});


test('deletion requires empty credentials and keeps a durable fence against reopening access',async()=>{
 const store=await testStore(),f=fakeRender(),s=service(store,f);await s.sealForDeletion('scout');await s.assertDeletionSealed('scout');await setup(s);
 await assert.rejects(s.assertDeletionSealed('scout'),/setup changed/);await change(s);
 await assert.rejects(s.sealForDeletion('scout'),/Remove this bot/);assert.equal((await s.state('scout')).status,'ready');
 await s.operate('scout','delete',{requestId:randomUUID(),id:'github'});await s.sealForDeletion('scout');
 await assert.rejects(s.allocation('scout'),/Review/);await assert.rejects(s.operate('scout','reconcile',{reviewed:true}),/deletion is pending/);
 await assert.rejects(change(s),/needs review/);await service(store,f).sealForDeletion('scout');await s.assertDeletionSealed('scout');
 assert.equal((await s.state('scout')).status,'pending');
});

test('group resolution rejects missing default metadata and exhausted pagination',async()=>{
 const f=fakeRender();delete f.baseline.isDefault;
 await assert.rejects(f.client.group(f.baseline.id),/does not belong/);
 const group={...f.baseline,isDefault:false,name:'shared'};
 await assert.rejects(assertUncredentialedGroup({listGroups:async()=>Array.from({length:100},()=>({sandboxGroup:group,cursor:'next'}))}),/resolve the default/);
});


test('uncredentialed allocation requires a matching owned explicit or default group',async()=>{
 const f=fakeRender();
 await assert.rejects(assertUncredentialedGroup({listGroups:async()=>[]},undefined,owner),/group.*required/);
 await assert.rejects(assertUncredentialedGroup({getGroup:async()=>({...f.baseline,ownerId:'tea-'+ 'b'.repeat(20)})},f.baseline.id,owner),/another Render workspace/);
 await assert.rejects(assertUncredentialedGroup({getGroup:async()=>({...f.baseline,id:'sbg-'+ 'b'.repeat(20)})},f.baseline.id,owner),/another group/);
 assert.equal(await assertUncredentialedGroup({getGroup:async()=>f.baseline},f.baseline.id,owner,f.client),f.baseline.id);
 assert.equal(await assertUncredentialedGroup({listGroups:async()=>[{sandboxGroup:f.baseline}]},undefined,owner,f.client),f.baseline.id);
});

test('shared group credentials block allocation and setup, including later additions and disabled grants',async()=>{
 const store=await testStore(),f=fakeRender(),s=service(store,f);
 const sdk={getGroup:async()=>f.baseline,listGroups:async()=>[{sandboxGroup:f.baseline}]};
 assert.equal(await assertUncredentialedGroup(sdk,undefined,owner,f.client),f.baseline.id);
 for(const enabled of [true,false]){
  f.credentials.get(f.baseline.id).set(config.id,{...config,enabled,value:canary});
  for(const id of [undefined,f.baseline.id])
   await assert.rejects(assertUncredentialedGroup(sdk,id,owner,f.client),/must contain no credentials/);
  await assert.rejects(setup(s),/must contain no credentials/);
  assert.equal(f.writes.length,0);
 }
 f.credentials.get(f.baseline.id).clear();f.setDeny(true);
 await assert.rejects(assertUncredentialedGroup(sdk,undefined,owner,f.client),/unavailable/);
 await assert.rejects(setup(s),/unavailable/);
 assert.equal(f.writes.length,0);
 f.setDeny(false);
 assert.equal(await assertUncredentialedGroup(sdk,undefined,owner,f.client),f.baseline.id);
});

test('private proxy grants can be changed while the bot sandbox is running',async()=>{
 const store=await testStore(),f=fakeRender();let running=false;
 const s=service(store,f,{assertStopped:()=>{if(running)throw new Error('Stop sandbox')}});
 await setup(s);running=true;
 await change(s);const before=await s.state('scout');assert.equal(before.credentials.length,1);
 await change(s,'scout','update');
 await s.operate('scout','delete',{id:config.id,requestId:randomUUID()});
 assert.equal((await s.state('scout')).credentials.length,0);
});
