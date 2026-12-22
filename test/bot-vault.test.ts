import {encryptSubmission} from '../web/lib/encrypt-submission.ts';
import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import {once} from 'node:events';
import {createApp} from '../src/server.ts';
import {migrateTenancy} from '../src/tenancy/schema.ts';
import {provisionIdentity,revokeMembership,quarantineRestoredTenancy} from '../src/tenancy/admin.ts';
import {TenancyStore} from '../src/tenancy/store.ts';
import {withoutVaultIdentity} from '../src/vault/environment.ts';
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {Store} from '../src/store.ts';
const stores:Store[]=[],schemas:string[]=[];
async function testStore(){
 if(!process.env.TEST_DATABASE_URL)throw new Error('Set TEST_DATABASE_URL');
 const schema='vault_test_'+randomBytes(10).toString('hex');
 const client=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await client.connect();
 try{await client.query(`CREATE SCHEMA ${schema}`)}finally{await client.end()}
 schemas.push(schema);const store=await Store.open(process.env.TEST_DATABASE_URL,{schema});
  await initializeLegacyStarterFixture(store);stores.push(store);return store;
}
after(async()=>{for(const store of stores)await store.close();if(!schemas.length)return;const client=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await client.connect();try{for(const schema of schemas)await client.query(`DROP SCHEMA ${schema} CASCADE`)}finally{await client.end()}});
import {BotVault} from '../src/vault/service.ts';
import {createVaultTables} from '../src/vault/schema.ts';
import {TransitCipher, type VaultCipher, type SecretContext} from '../src/vault/cipher.ts';
import {metadata} from '../src/credentials/validation.ts';
import {secretSpec} from '../src/vault/validation.ts';
import {record} from '../shared/contracts/validation.ts';
import type {CredentialMetadata,BotCredentialState} from '../shared/contracts/bot-credentials.ts';
import {REQUEST_SECRET_TOOL} from '../shared/contracts/vault.ts';
import {createModelClient} from '../src/providers/model.ts';
import {checkStrictSchema} from './helpers/openai-schema.ts';

const canary='synthetic-only-never-in-metadata';
const textSpec={name:'Test secret',purpose:'Test isolation',kind:'text'};
const httpSpec={name:'Example API',purpose:'Read my profile',kind:'http-header',domain:'api.github.com',header:'Authorization',bearer:true,methods:['GET'],paths:['/user']};
function cipherFixture():VaultCipher {
 const key=randomBytes(32);
 return {
  async seal(value,context){const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);cipher.setAAD(Buffer.from(JSON.stringify(context)));return 'vault:v1:'+Buffer.concat([nonce,cipher.update(value),cipher.final(),cipher.getAuthTag()]).toString('base64')},
  async open(value,context){const blob=Buffer.from(value.replace('vault:v1:',''),'base64'),cipher=createDecipheriv('aes-256-gcm',key,blob.subarray(0,12));cipher.setAAD(Buffer.from(JSON.stringify(context)));cipher.setAuthTag(blob.subarray(-16));return Buffer.concat([cipher.update(blob.subarray(12,-16)),cipher.final()])},
 };
}
async function fixture(cipher:VaultCipher=cipherFixture()) {
 const store=await testStore();assert.ok(store.client);await createVaultTables(store.client);
 let authorized=true,lose=false,writes=0;
 const entries=new Map<string,Map<string,CredentialMetadata>>();
 const state=(bot:string):BotCredentialState=>({configured:true,status:'ready',available:true,credentials:[...(entries.get(bot)?.values()??[])]});
 const broker={
  binding:async(bot:string)=>({botId:bot,ownerId:'test',groupId:'sbg-'+bot,groupName:'test-'+bot,status:'ready' as const,operation:null,source:'base' as const}),
  state:async(bot:string)=>state(bot),
  operate:async(bot:string,action:string,value:unknown)=>{
   const input=record(value);if(action==='reconcile')return state(bot);
   writes++;let items=entries.get(bot);if(!items){items=new Map();entries.set(bot,items)}
   if(action==='create'||action==='update'){if(action==='create')assert.equal(input.value,canary);const meta=metadata(input.credential);items.set(meta.id,meta)}
   else items.delete(String(input.id));
   if(lose)throw new Error(canary);return state(bot);
  },
 };
 const vault=new BotVault(store,{cipher,broker,authorize:async()=>{if(!authorized)throw new Error('denied')}});
 return {store,vault,broker,entries,writes:()=>writes,deny:()=>{authorized=false},lose:()=>{lose=true},recover:()=>{lose=false}};
}
test('secrets are encrypted, metadata-only, per-bot, single-submit and revocable',async()=>{
 const f=await fixture(),request=await f.vault.request('scout',textSpec,'request-1');
 await assert.rejects(f.vault.operate('maker','save',{id:request.id,value:canary}),/closed or expired/);
 await f.vault.operate('scout','save',{id:request.id,value:canary});
 await assert.rejects(f.vault.operate('scout','save',{id:request.id,value:canary}),/closed or expired/);
 assert.equal((await f.vault.state('maker')).secrets.length,0);
 assert.equal((await f.vault.state('scout')).secrets.length,1);
 assert.ok(!JSON.stringify(await f.store.query('SELECT json,ciphertext FROM bot_vault_secrets')).includes(canary));
 assert.ok(!JSON.stringify(await f.vault.state('scout')).includes('ciphertext'));
 await assert.rejects(f.vault.operate('maker','delete',{id:request.id}),/not found/);
 await assert.rejects(f.vault.operate('scout','connect',{id:request.id}),/storage-only/);
 await assert.rejects(f.vault.assertEmpty('scout'),/Remove/);
 await f.vault.operate('scout','delete',{id:request.id});await f.vault.assertEmpty('scout');
 f.deny();await assert.rejects(f.vault.state('scout'),/denied/);
});
test('cancel and expiry are rechecked after encryption before persistence',async()=>{
 let complete:((value:string)=>void)|undefined;
 const f=await fixture({seal:()=>new Promise(resolve=>{complete=resolve}),open:async()=>Buffer.alloc(0)});
 const request=await f.vault.request('scout',textSpec,'request-race');
 const saving=f.vault.save('scout',request.id,canary);
 while(!complete)await new Promise(resolve=>setTimeout(resolve,1));
 await f.vault.cancel('scout',request.id);complete('vault:v1:YWJj');
 await assert.rejects(saving,/closed or expired/);assert.equal((await f.vault.state('scout')).secrets.length,0);
 const expired=await f.vault.request('scout',textSpec,'request-expiry');
 await f.store.query('UPDATE bot_secret_requests SET json=$2 WHERE id=$1',[expired.id,{...expired,expiresAt:0}]);
 await assert.rejects(f.vault.save('scout',expired.id,canary),/closed or expired/);
});
test('broker projection is explicit, per-bot and never automatically retried after uncertainty',async()=>{
 const f=await fixture(),request=await f.vault.request('scout',httpSpec,'request-http');
 await f.vault.save('scout',request.id,canary);assert.equal(f.writes(),0);
 await assert.rejects(f.vault.operate('maker','connect',{id:request.id}),/not found/);
 f.lose();await assert.rejects(f.vault.operate('scout','connect',{id:request.id}),e=>e instanceof Error&&!e.message.includes(canary));
 assert.equal(f.writes(),1);assert.equal((await f.vault.state('scout')).secrets[0].status,'unknown');
 await assert.rejects(f.vault.operate('scout','connect',{id:request.id}),/Review/);assert.equal(f.writes(),1);
 f.recover();await f.vault.operate('scout','review',{id:request.id});assert.equal(f.writes(),1);
 assert.equal((await f.vault.state('scout')).secrets[0].status,'connected');
 await f.vault.operate('scout','delete',{id:request.id});assert.equal(f.writes(),2);assert.equal(f.entries.get('scout')?.size,0);
});
test('stored ciphertext cannot be reassigned to another bot or secret',async()=>{
 const f=await fixture(),a=await f.vault.request('scout',httpSpec,'a'),b=await f.vault.request('maker',httpSpec,'b');
 await f.vault.save('scout',a.id,canary);await f.vault.save('maker',b.id,canary);
 await f.store.query('UPDATE bot_vault_secrets SET ciphertext=(SELECT ciphertext FROM bot_vault_secrets WHERE id=$1) WHERE id=$2',[a.id,b.id]);
 await assert.rejects(f.vault.operate('maker','connect',{id:b.id}),/could not be confirmed/);assert.equal(f.writes(),0);
});
test('review rejects changed broker grants without retrying or granting broader access',async()=>{
 const f=await fixture(),request=await f.vault.request('scout',httpSpec,'changed-grant');
 await f.vault.save('scout',request.id,canary);await f.vault.operate('scout','connect',{id:request.id});
 const items=f.entries.get('scout');assert.ok(items);const access=items.get('vault-'+request.id);assert.ok(access);
 items.set(access.id,{...access,methods:['GET','POST']});
 await assert.rejects(f.vault.operate('scout','review',{id:request.id}),/differs from the saved form/);
 assert.equal(f.writes(),1);assert.equal((await f.vault.state('scout')).secrets[0].status,'unknown');
 await assert.rejects(f.vault.operate('scout','delete',{id:request.id}),/Review/);
 items.delete(access.id);await f.vault.operate('scout','review',{id:request.id});
 assert.equal((await f.vault.state('scout')).secrets[0].status,'stored');
});
test('task forms reject stopped and superseded tasks, including changes during encryption',async()=>{
 let complete:((value:string)=>void)|undefined;
 const f=await fixture({seal:()=>new Promise(resolve=>{complete=resolve}),open:async()=>Buffer.alloc(0)});
 const task=await f.store.createTask('scout','Use a secure form');await f.store.saveTask({...task,status:'running'});
 const request=await f.vault.request('scout',textSpec,'task-form',task);
 const saving=f.vault.save('scout',request.id,canary);
 while(!complete)await new Promise(resolve=>setTimeout(resolve,1));
 await f.store.saveTask({...task,status:'interrupted'});complete('vault:v1:YWJj');
 await assert.rejects(saving,/changed or stopped/);assert.equal((await f.vault.state('scout')).secrets.length,0);
 await f.store.saveTask({...task,status:'completed'});
 await f.store.createTask('scout','A new request');
 await assert.rejects(f.vault.save('scout',request.id,canary),/changed or stopped/);
 await assert.rejects(f.vault.request('maker',textSpec,'cross-task',task),/direct user conversation/);
 await assert.rejects(f.vault.request('scout',textSpec,'handoff-form',{...task,parentId:'parent'}),/direct user conversation/);
});
test('request validation forbids embedded values, cross-bot targets and implicit scope',()=>{
 for(const input of [{...textSpec,value:canary},{...textSpec,botId:'maker'},{...httpSpec,methods:[]},{...httpSpec,paths:undefined},{...httpSpec,paths:['/*']},{...httpSpec,domain:'localhost'}])assert.throws(()=>secretSpec(input,'a'));
});
test('Transit validates TLS config, scopes cryptographic context and redacts provider failures',async()=>{
 const config={address:'https://localhost:8200',roleId:'role',secretId:'synthetic-role-secret',ca:'synthetic-ca',servername:'render-bots-vault'};
 assert.throws(()=>new TransitCipher({...config,address:'http://localhost:8200'}));
 const seen:{path:string;body:unknown}[]=[];
 const cipher=new TransitCipher(config,async(path,body)=>{seen.push({path,body});return path.includes('login')?{auth:{client_token:'synthetic-token',lease_duration:60}}:path.includes('encrypt')?{data:{ciphertext:'vault:v1:YWJj'}}:{data:{plaintext:Buffer.from(canary).toString('base64')}}});
 const context:SecretContext={workspaceId:'w',botId:'a',secretId:'s',version:'v'};
 await cipher.seal(canary,context);assert.equal((await cipher.open('vault:v1:YWJj',context)).toString(),canary);
 assert.deepEqual(JSON.parse(Buffer.from(String(record(seen[1].body).context),'base64').toString()),['render-bots-vault-v1','w','a','s','v']);
 let calls=0;const broken=new TransitCipher(config,async()=>{calls++;throw new Error(canary)});
 await assert.rejects(broken.seal(canary,context),/Secret storage is unavailable/);assert.equal(calls,1);
});
test('request_secret is accepted by the strict model adapter without a value parameter',async()=>{
 const model=createModelClient({env:{MODEL_PROVIDER:'openai',MODEL_AUTH_MODE:'workload-identity',RENDER:'true',OPENAI_IDENTITY_PROVIDER_ID:'idp_fixture',OPENAI_SERVICE_ACCOUNT_ID:'svc_fixture',OPENAI_IDENTITY_TOKEN_FILE:'/fixture/token'},credentials:{getHeaders:async()=>({Authorization:'Bearer fixture'}),invalidate(){}},fetch:async(_url,init)=>{
  const body:unknown=JSON.parse(String(init?.body));const tools=record(body).tools;assert.ok(Array.isArray(tools));checkStrictSchema(record(tools[0]).parameters,'request_secret');assert.ok(!('value' in record(record(record(tools[0]).parameters).properties)));
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{id:'r',status:'completed',model:'gpt-6.1-sol',output:[{type:'function_call',id:'fc',call_id:'call',name:'request_secret',arguments:JSON.stringify({...textSpec,domain:null,methods:null,paths:null,header:null,bearer:null}),status:'completed'}],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}})+'\n\n',{headers:{'content-type':'text/event-stream'}});
 }});
 const result=await model({system:'Test',messages:[{role:'user',content:[{type:'text',text:'Test'}]}],tools:[REQUEST_SECRET_TOOL]});
 const call=result.content.find(block=>block.type==='tool_use');assert.ok(call&&call.type==='tool_use');
 assert.equal(secretSpec(call.input,'strict-tool-form').kind,'text');
});

test('vault bootstrap identity is excluded from child processes',()=>{assert.deepEqual(withoutVaultIdentity({PATH:'/bin',BOT_VAULT_SECRET_ID:canary,BOT_VAULT_SEAL_SEED:canary,BOT_VAULT_TLS_KEY_PEM:canary}),{PATH:'/bin'})});

test('tenant row policies deny foreign ciphertext and forms, including raw SQL',async t=>{
 const url=process.env.TEST_DATABASE_URL;if(!url)throw new Error('Set TEST_DATABASE_URL');
 const suffix=randomBytes(10).toString('hex'),schema='vault_tenant_'+suffix,role='vault_runtime_'+suffix,password=randomBytes(24).toString('hex');
 const admin=new pg.Client({connectionString:url});await admin.connect();let tenancy:TenancyStore|undefined;
 t.after(async()=>{await tenancy?.close();try{await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.query(`DROP OWNED BY ${role}`);await admin.query(`DROP ROLE ${role}`)}finally{await admin.end()}});
 const result=await admin.query<{sql:string}>("SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT',$1::text,$2::text) AS sql",[role,password]);await admin.query(result.rows[0].sql);
 await migrateTenancy(url,{schema,runtimeRole:role});
 const a=await provisionIdentity(url,{schema,issuer:'https://identity.example',subject:'alice'}),b=await provisionIdentity(url,{schema,issuer:'https://identity.example',subject:'bob'});
 const runtime=new URL(url);runtime.username=role;runtime.password=password;tenancy=await TenancyStore.open(runtime.href,{schema});
 const A=tenancy.scopedStore(a.workspaceId),B=tenancy.scopedStore(b.workspaceId),botA=await A.createBot({name:'Alice'},'alice'),botB=await B.createBot({name:'Bob'},'bob');
 const f=await fixture();const cipher=cipherFixture();
 const av=new BotVault(A,{cipher,broker:f.broker,authorize:()=>A.assertMembership(a)}),bv=new BotVault(B,{cipher,broker:f.broker,authorize:()=>B.assertMembership(b)});
 const request=await av.request(botA.id,textSpec,'req');await av.save(botA.id,request.id,canary);
 assert.deepEqual(await B.query('SELECT ciphertext FROM bot_vault_secrets WHERE id=$1',[request.id]),[]);
 assert.deepEqual(await B.query('SELECT json FROM bot_secret_requests WHERE id=$1',[request.id]),[]);
 await assert.rejects(bv.state(botA.id),/not found/);
 await assert.rejects(bv.operate(botB.id,'delete',{id:request.id}),/not found/);
 assert.equal((await av.state(botA.id)).secrets.length,1);
 await revokeMembership(url,{schema,...a});await assert.rejects(av.state(botA.id),/denied/);
 await tenancy.close();tenancy=undefined;
 const database=await admin.query<{name:string}>('SELECT current_database() AS name');
 await quarantineRestoredTenancy(url,{schema,expectedDatabase:database.rows[0].name,operationId:randomUUID()});
 assert.equal((await admin.query(`SELECT id FROM ${schema}.bot_vault_secrets`)).rowCount,0);
 assert.equal((await admin.query(`SELECT id FROM ${schema}.bot_secret_requests`)).rowCount,0);
});

test('vault HTTP enforces sign-in, origin, body limits and metadata-only readback',async t=>{
 const store=await testStore();const config={port:0,password:'vault-synthetic-password',bridgeSecret:'b'.repeat(40),publicUrl:'https://app.example',agentConfigured:false,executionEnabled:false,seconds:600};
 const app=await createApp(config,{dispatch:async()=>{throw new Error('No workflows in this test')},terminate:async()=>{},vaultCipher:cipherFixture()},store);
 t.after(()=>app.close());app.server.listen(0,'127.0.0.1');await once(app.server,'listening');const address=app.server.address();assert.ok(address&&typeof address!=='string');config.port=address.port;
 const base=`http://127.0.0.1:${address.port}`;let cookie='';
 const send=(path:string,body?:unknown,origin=base)=>fetch(base+path,{method:body===undefined?'GET':'POST',headers:{Cookie:cookie,...(body===undefined?{}:{Origin:origin,'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
 const path='/api/bots/scout/vault';assert.equal((await send(path)).status,401);
 const login=await send('/login',{password:config.password});cookie=login.headers.get('set-cookie')?.split(';')[0]??'';assert.ok(cookie);
 assert.equal((await send(path+'/request',{spec:textSpec,requestId:'bad-origin'},'https://evil.example')).status,403);
 const response=await send(path+'/request',{spec:textSpec,requestId:'form'});assert.equal(response.status,200);const request:unknown=await response.json();const id=record(request).id;assert.equal(typeof id,'string');
 assert.equal((await send(path+'/save',{id,value:canary})).status,400);
 const challenge=await send(path+'/challenge',{id,action:'save'});
 assert.equal(challenge.headers.get('cache-control'),'no-store');
 const encrypted=await encryptSubmission(canary,await challenge.json(),'bot-secret+jwe');
 const saved=await send(path+'/save',{id,encrypted});assert.equal(saved.status,200);assert.ok(!(await saved.text()).includes(canary));
 assert.equal((await send(path+'/save',{id,encrypted})).status,400);
 const listing=await send(path);assert.equal(listing.headers.get('cache-control'),'no-store');const body=await listing.text();assert.ok(!body.includes(canary)&&!body.includes('ciphertext'));
 assert.equal((await send('/api/bots/maker/vault/delete',{id})).status,400);
 const large=await send(path+'/save',{id,value:'x'.repeat(110000)});assert.equal(large.status,400);assert.ok(!(await large.text()).includes('x'.repeat(100)));
 await assert.rejects(app.lab.deleteBot('scout'),/Remove this bot/);
 await send(path+'/delete',{id});await app.lab.deleteBot('scout');
 assert.deepEqual(await store.query("SELECT id FROM bot_secret_requests WHERE bot_id='scout'"),[]);
});

test('save acknowledgement commits once, contains no value, and survives a repeated submit',async()=>{
 const f=await fixture(),r=await f.vault.request('scout',textSpec,'ack');
 await f.vault.operate('scout','save',{id:r.id,value:canary});
 await assert.rejects(f.vault.operate('scout','save',{id:r.id,value:canary}));
 const chats=await f.store.chats('scout'),acks=chats.filter(m=>m.id===`secret-saved-${r.id}`);
 assert.equal(acks.length,1);assert.equal(acks[0].kind,'assistant');assert.match(acks[0].content,/Saved Test secret securely/);assert.match(acks[0].content,/stored only/);
 assert.ok(!JSON.stringify(chats).includes(canary));assert.ok(!(await f.store.chats('maker')).some(m=>m.id===acks[0].id));
});
test('failed save has no acknowledgement and replacement rotates ciphertext without widening the grant',async()=>{
 const f=await fixture(),r=await f.vault.request('scout',httpSpec,'replace-original');
 await f.vault.save('scout',r.id,canary);const old=(await f.vault.state('scout')).secrets[0];
 await f.vault.operate('scout','connect',{id:r.id});
 await assert.rejects(f.vault.replace('scout',r.id,'connected-replacement'),/Disconnect/);
 await f.vault.operate('scout','disconnect',{id:r.id});assert.equal(f.entries.get('scout')?.size,0);
 const replacement=await f.vault.replace('scout',r.id,'replacement');
 await assert.rejects(f.vault.save('maker',replacement.id,canary));
 const competing=await f.vault.replace('scout',r.id,'stale-replacement');
 await f.vault.save('scout',replacement.id,canary);
 const now=(await f.vault.state('scout')).secrets;
 assert.equal(now.length,1);assert.equal(now[0].id,old.id);assert.notEqual(now[0].version,old.version);assert.deepEqual(now[0].access,old.access);assert.equal(now[0].status,'stored');
 await assert.rejects(f.vault.save('scout',competing.id,canary),/changed/);
 assert.ok(!(await f.store.chats('scout')).some(m=>m.id===`secret-saved-${competing.id}`));
 await f.vault.operate('scout','connect',{id:r.id});assert.equal(f.entries.get('scout')?.size,1);
});
test('secret tools are per-bot, metadata-only and never replay uncertain provider operations',async()=>{
 const f=await fixture(),task=await f.store.createTask('scout','Manage a secret'),other=await f.store.createTask('maker','Other bot');
 const r=await f.vault.request('scout',httpSpec,'tools');await f.vault.save('scout',r.id,canary);
 assert.equal(record(await f.vault.tool(task,'list_secrets',{},'list')).available,true);
 assert.ok(!JSON.stringify(await f.vault.tool(task,'list_secrets',{},'list')).includes(canary));
 assert.deepEqual(record(await f.vault.tool(other,'list_secrets',{},'list')).secrets,[]);
 await assert.rejects(f.vault.tool(task,'list_secrets',{botId:'maker'},'bad'));
 await assert.rejects(f.vault.tool(other,'manage_secret',{id:r.id,action:'connect'},'cross'),/not found/);
 await assert.rejects(f.vault.tool(task,'manage_secret',{id:r.id,action:'connect',value:canary},'value'));
 f.lose();await assert.rejects(f.vault.tool(task,'manage_secret',{id:r.id,action:'connect'},'uncertain'));
 assert.equal(f.writes(),1);
 await assert.rejects(f.vault.tool(task,'manage_secret',{id:r.id,action:'connect'},'uncertain'),/not confirmed/);assert.equal(f.writes(),1);
 f.recover();await f.vault.tool(task,'manage_secret',{id:r.id,action:'review'},'review');assert.equal(f.writes(),1);
 await f.vault.tool(task,'manage_secret',{id:r.id,action:'disconnect'},'disconnect');assert.equal(f.writes(),2);
 await f.vault.tool(task,'manage_secret',{id:r.id,action:'disconnect'},'disconnect');assert.equal(f.writes(),2);
 await assert.rejects(f.vault.tool(task,'manage_secret',{id:r.id,action:'delete'},'disconnect'),/changed/);
});

test('first HTTP connection prepares isolation once and failed setup never grants access',async()=>{
 const f=await fixture();let configured=false,setups=0,stopped=false;
 const vault=new BotVault(f.store,{cipher:cipherFixture(),authorize:async()=>{},broker:{...f.broker,
  binding:async bot=>configured?f.broker.binding(bot):null,
  operate:async(bot,action,input)=>{if(action==='setup'){if(!stopped)throw Error('Cleanup required');setups++;configured=true;return f.broker.state(bot)}return f.broker.operate(bot,action,input)},
 }});
 const r=await vault.request('scout',httpSpec,'auto-isolation');await vault.save('scout',r.id,canary);
 assert.equal(setups,0);await assert.rejects(vault.operate('scout','connect',{id:r.id}),/Cleanup required/);
 assert.equal((await vault.state('scout')).secrets[0].status,'stored');assert.equal(f.writes(),0);
 stopped=true;await vault.operate('scout','connect',{id:r.id});assert.equal(setups,1);
 await vault.operate('scout','disconnect',{id:r.id});await vault.operate('scout','connect',{id:r.id});assert.equal(setups,1);
});

test('HTTP form submission connects automatically and reports partial success truthfully',async()=>{
 const f=await fixture(),r=await f.vault.request('scout',httpSpec,'automatic-save');
 const result=await f.vault.operate('scout','save',{id:r.id,value:canary});
 assert.equal(record(record(result).secret).status,'connected');assert.equal(f.writes(),1);
 assert.match((await f.store.chatMessage('scout',`secret-saved-${r.id}`)).content,/ready to use/);
 const other=await f.vault.request('scout',httpSpec,'failed-connect');f.lose();
 const failed=await f.vault.operate('scout','save',{id:other.id,value:canary});
 assert.equal(typeof record(failed).connectionError,'string');assert.equal(record(record(failed).secret).status,'unknown');
 assert.match((await f.store.chatMessage('scout',`secret-saved-${other.id}`)).content,/Saved.*could not connect/);
 await assert.rejects(f.vault.operate('scout','save',{id:other.id,value:canary}));assert.equal(f.writes(),2);
 assert.ok(!JSON.stringify(failed).includes(canary));
});

test('fixed header schemes and format repair never change scope or disclose the value',async()=>{
 const f=await fixture(),r=await f.vault.request('scout',{...httpSpec,scheme:'client-id'},'scheme');
 assert.equal(r.access?.injection.template,'Client-ID ${SECRET}');
 await f.vault.operate('scout','save',{id:r.id,value:canary});
 const before=(await f.vault.state('scout')).secrets[0];
 await f.vault.operate('scout','format',{id:r.id,scheme:'bearer'});
 const after=(await f.vault.state('scout')).secrets[0];assert.equal(after.access?.injection.template,'Bearer ${SECRET}');
 assert.deepEqual(after.access?.paths,before.access?.paths);assert.equal(after.access?.domain,before.access?.domain);assert.equal(after.version,before.version);
 assert.equal(f.entries.get('scout')?.get('vault-'+r.id)?.injection.template,'Bearer ${SECRET}');
 await assert.rejects(f.vault.operate('maker','format',{id:r.id,scheme:'raw'}),/not found/);
 await assert.rejects(f.vault.operate('scout','format',{id:r.id,scheme:canary}),/supported/);
 await f.vault.operate('scout','disconnect',{id:r.id});
 const replacement=await f.vault.replace('scout',r.id,'format-replacement');assert.equal(replacement.access?.injection.template,'Bearer ${SECRET}');
});
test('first-use sandbox replacement stores the task form before stopping its task',async()=>{
 const f=await fixture(),task=await f.store.createTask('scout','Save then use');await f.store.saveTask({...task,status:'completed'});
 const r=await f.vault.request('scout',httpSpec,'defer-before-stop',task);
 const result=await f.vault.operate('scout','save',{id:r.id,value:canary,deferConnection:true});assert.equal(record(record(result).secret).status,'stored');assert.equal(f.writes(),0);
 await f.store.saveTask({...task,status:'interrupted'});await f.vault.operate('scout','connect',{id:r.id});assert.equal(f.writes(),1);
});

test('runtime rejects deleted secret references normally and commits uncertain broker fences',async t=>{
 const {Lab}=await import('../src/lab.ts'),{botVault}=await import('../src/vault/runtime.ts');
 const f=await fixture();const lab=await Lab.open(f.store,{agentConfigured:true,seconds:600,publicUrl:'https://example.test',port:0,bridgeSecret:'b'.repeat(40)},{dispatch:async()=> 'run',terminate:async()=>{},vaultCipher:cipherFixture()});t.after(()=>lab.close());
 lab.credentials.binding=f.broker.binding;lab.credentials.operate=f.broker.operate;lab.credentials.state=f.broker.state;
 const vault=botVault(lab),r=await vault.request('scout',httpSpec,'deleted-form');await vault.save('scout',r.id,canary);await vault.operate('scout','delete',{id:r.id});
 const task=await lab.submit('scout','Manage credentials');await lab.pump('scout');const pending=await f.store.task(task.id),identity={attemptId:pending.attemptId,executionId:'worker'};await lab.claimRun(task.id,identity);
 const call=(args:Record<string,unknown>,callId:string)=>lab.taskTool(task.id,{...identity,epoch:0,name:'manage_secret',args,callId});
 const missing=record(await call({id:r.id,action:'disconnect'},'missing'));
 assert.equal(missing.isError,true);assert.equal(record(missing.error).code,'secret_not_found');
 const list=record(await lab.taskTool(task.id,{...identity,epoch:0,name:'list_secrets',args:{},callId:'list'}));assert.deepEqual(list.secrets,[]);assert.deepEqual(list.requests,[]);
 const current=await vault.request('scout',httpSpec,'pending-connection');await vault.save('scout',current.id,canary);f.lose();
 await assert.rejects(call({id:current.id,action:'connect'},'connect'),e=>e instanceof Error&&'code' in e&&e.code==='connection_unknown');
 assert.equal((await vault.state('scout')).secrets[0].status,'unknown');assert.ok(await f.store.receipt(task.id,'vault:connect'));assert.equal(f.writes(),1);
 const duplicate=record(await call({id:current.id,action:'connect'},'connect'));assert.equal(record(duplicate.error).code,'review_required');assert.equal(f.writes(),1);
 await f.store.saveTask({...await f.store.task(task.id),status:'interrupted'});await assert.rejects(call({id:current.id,action:'review'},'stale'));
});

 test('an explicit all-paths request preserves GET-only scope through secure save and broker connection',async()=>{
 const f=await fixture();const request=await f.vault.request('scout',{...httpSpec,domain:'api.render.com',paths:[]},'all-paths');
 assert.deepEqual(request.access?.methods,['GET']);assert.deepEqual(request.access?.paths,[]);
 const result=await f.vault.operate('scout','save',{id:request.id,value:canary});
 assert.equal(record(record(result).secret).status,'connected');
 const access=[...(f.entries.get('scout')?.values()??[])][0];
 assert.equal(access.domain,'api.render.com');assert.deepEqual(access.methods,['GET']);assert.deepEqual(access.paths,[]);
 assert.ok(!JSON.stringify(await f.vault.state('scout')).includes(canary));
 });
