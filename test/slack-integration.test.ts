import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {testTenancy} from './helpers/model-database.ts';
import {assignCompanyMembership} from '../src/tenancy/companies.ts';
import {migrateTenancy} from '../src/tenancy/schema.ts';
import {TenancyStore} from '../src/tenancy/store.ts';
import {createApp} from '../src/server.ts';
import {MultiplayerService} from '../src/multiplayer/service.ts';
import {DEFAULT_MULTIPLAYER_POLICY} from '../shared/contracts/multiplayer.ts';
import type {WorkspaceApp} from '../src/runtime-types.ts';
import type {SlackBlock} from '../src/slack/blocks.ts';
import type {SlackConfig} from '../src/slack/config.ts';
import {SlackService} from '../src/slack/service.ts';
import {SlackRepository,type SlackConversation} from '../src/slack/repository.ts';
import {SLACK_TABLES} from '../src/slack/schema.ts';
import {slackHash,type SlackMessage} from '../src/slack/events.ts';
import type {SlackTransport} from '../src/slack/transport.ts';

const config:SlackConfig={signingSecret:'fixture-signing-secret',appId:'A123',teamId:'T123',botUserId:'U999',botToken:'xoxb-fixture-token'};
let sequence=0;
function message(text:string,patch:Partial<SlackMessage>={}):SlackMessage {
 const ts=`1795089600.${String(++sequence).padStart(6,'0')}`;
 const value={teamId:'T123',userId:'U123',channelId:'D123',ts,threadTs:ts,text,direct:true,mention:false,...patch};
 return {...value,id:slackHash([value.teamId,value.channelId,value.ts])};
}
async function fixture(t:TestContext) {
 const apps=new Map<string,WorkspaceApp>();
 t.after(async()=>{for(const app of apps.values())await app.close()});
 const f=await testTenancy(t,{legacyStarters:false});
 for(const scope of [f.a,f.b])await assignCompanyMembership(f.adminUrl,{schema:f.schema,...scope,companyId:'acme',companyName:'Acme'});
 const multiplayer=new MultiplayerService(f.tenancy,async scope=>{
  const previous=apps.get(scope.workspaceId);if(previous)return previous;
  const app=await createApp({port:0,seconds:600,publicUrl:'https://example.test',appUrl:'https://example.test',bridgeSecret:'b'.repeat(40),agentConfigured:true,managedReadiness:true,tenantScope:scope,routinesEnabled:false,agentPrewarmEnabled:false},{dispatch:async()=>{throw new Error('No live execution permitted')},terminate:async()=>{},assertMembership:()=>f.tenancy.assertMembership(scope),authorizeMultiplayerExecution:async(bot,task)=>{await multiplayer.authorizeExecution(scope,bot,task);await service.authorizeExecution(scope,bot)}},f.tenancy.scopedStore(scope.workspaceId));
  apps.set(scope.workspaceId,app);return app;
 });
 const sent:Array<{channel:string;thread:string;text:string;blocks?:SlackBlock[]}>=[];
 let uncertain=false,accepting=true;
 const transport:SlackTransport={verify:async()=>{},photo:async()=>null,send:async(channel,thread,text,blocks)=>{
  const rows=await f.A.query<{status:string}>("SELECT status FROM slack_outbox WHERE json->>'text'=$1",[text]);
  assert.ok(rows.some(row=>row.status==='sending'),'claim commits before send');
  sent.push({channel,thread,text,blocks});if(uncertain)throw new Error('Unknown delivery');
 }};
 const service=new SlackService(f.tenancy,multiplayer,config,()=>accepting,transport);
 const owned=await f.A.createBot({name:'Atlas',instructions:'OWNER PRIVATE INSTRUCTIONS',enabledTools:[]},'atlas');
 await f.A.chat(owned.id,'user','OWNER PRIVATE CHAT');
 const settings=await multiplayer.settings(f.a,owned.id);
 await multiplayer.policy(f.a,owned.id,{expectedRevision:settings.bot.policyRevision,policy:{...DEFAULT_MULTIPLAYER_POLICY,sharedInstructions:'SHARED INSTRUCTIONS'}});
 const link=await service.beginLink(f.a);
 await service.receive(message(`link ${link.code}`));
 await service.tick();sent.length=0;
 await service.save(f.a,{version:0,enabled:true,bots:[{botId:owned.id,alias:'atlas'}],defaultBotId:owned.id,channels:[{channelId:'C123',botId:owned.id}]});
 const conversation=async()=> (await f.A.query<SlackConversation>('SELECT * FROM slack_conversations ORDER BY id'))[0];
 const complete=async(text:string)=>{
  const row=await conversation(),thread=await multiplayer.thread(f.a,row.thread_id),task=await f.A.task(thread.tasks.at(-1)!.id);
  await f.A.chat(task.botId,'bot',text,{taskId:task.id});
  await f.A.saveTask({...task,status:'completed',finishedAt:Date.now()});
  return task;
 };
 return {...f,service,multiplayer,owned,sent,transport,conversation,complete,setUncertain:(value:boolean)=>{uncertain=value},stop:()=>{accepting=false}};
}

test('Slack linking is single-use, hash-only, DM-only and tenant-scoped; revocation stops identity lookup',async t=>{
 const f=await testTenancy(t,{legacyStarters:false}),repository=new SlackRepository(f.tenancy);
 const first=await repository.beginLink(f.a),replacement=await repository.beginLink(f.a);
 assert.equal(await repository.finishLink(message(`link ${first.code}`)),null);
 assert.equal(await repository.finishLink(message(`link ${replacement.code}`,{direct:false,channelId:'C123'})),null);
 assert.equal((await f.A.query('SELECT * FROM slack_accounts')).length,0);
 const stored=JSON.stringify(await f.A.query('SELECT * FROM slack_link_codes'));
 assert.doesNotMatch(stored,new RegExp(replacement.code));
 assert.deepEqual(await f.B.query('SELECT * FROM slack_link_codes'),[]);
 assert.deepEqual(await repository.finishLink(message(`link ${replacement.code}`)),f.a);
 assert.equal(await repository.finishLink(message(`link ${replacement.code}`)),null);
 assert.deepEqual(await f.tenancy.resolveSlackIdentity('T123','U123'),f.a);
 assert.equal(await f.tenancy.resolveSlackIdentity('TOTHER','U123'),null);
 assert.deepEqual(await f.B.query('SELECT * FROM slack_accounts'),[]);
 assert.deepEqual(await f.B.query("UPDATE slack_accounts SET slack_user_id='UHIJACK' RETURNING workspace_id"),[]);
 assert.equal((await f.A.query('SELECT * FROM slack_inbox')).length,0,'link secrets never enter inbox');
 const other=await repository.beginLink(f.b);
 await assert.rejects(repository.finishLink(message(`link ${other.code}`)));
 await f.admin.query(`UPDATE ${f.schema}.tenant_memberships SET authorization_version=authorization_version+1 WHERE workspace_id=$1`,[f.a.workspaceId]);
 assert.equal(await f.tenancy.resolveSlackIdentity('T123','U123'),null);
 const expired=await repository.beginLink(f.b);
 await f.B.query('UPDATE slack_link_codes SET expires_at=0');
 assert.equal(await repository.finishLink(message(`link ${expired.code}`,{userId:'UOTHER'})),null);
});

test('Slack retains once, starts isolated shared conversations and follows only the linked user',async t=>{
 const f=await fixture(t),start=message('atlas investigate this',{channelId:'C123',direct:false,mention:true});
 for(const denied of [message('unlinked',{userId:'UOTHER'}),message('unmentioned',{channelId:'C123',direct:false})])await f.service.receive(denied);
 assert.deepEqual(await f.A.query('SELECT * FROM slack_inbox'),[]);
 await f.service.receive(start);await f.service.receive(start);
 assert.equal((await f.A.query('SELECT * FROM slack_inbox')).length,1);
 assert.equal((await f.A.tasks()).length,0,'acknowledgement performs no task work');
 await f.service.tick();
 const row=await f.conversation();assert.ok(row,'conversation created');
 const thread=await f.multiplayer.thread(f.a,row.thread_id);assert.equal(thread.tasks.length,1);assert.match(thread.title,/Slack C123/);
 assert.doesNotMatch(JSON.stringify(thread),/OWNER PRIVATE/);
 const task=await f.A.task(thread.tasks[0].id),execution=await f.A.bot(task.botId);
 assert.equal(execution.instructions,'SHARED INSTRUCTIONS');assert.notEqual(execution.id,f.owned.id);
 await f.service.authorizeExecution(f.a,execution);
 await assert.rejects(f.multiplayer.thread(f.b,row.thread_id));
 await f.service.receive({...start,text:'changed'}).then(()=>assert.fail('changed retry accepted'),()=>{});
 await f.complete('Shared answer');await f.service.tick();
 assert.equal(f.sent.length,1);assert.equal(f.sent[0].thread,start.ts);assert.match(f.sent[0].text,/Shared answer/);assert.doesNotMatch(f.sent[0].text,/OWNER PRIVATE/);
 await f.service.tick();assert.equal(f.sent.length,1,'delivered replies are not repeated');
 await f.service.receive(message('continue',{channelId:'C123',direct:false,threadTs:start.ts}));await f.service.tick();
 assert.equal((await f.multiplayer.thread(f.a,row.thread_id)).tasks.length,2);
 const settings=await f.service.settings(f.a);assert.doesNotMatch(JSON.stringify(settings),/xoxb|signing-secret|OWNER PRIVATE/);
 await f.service.save(f.a,{...settings.preferences,enabled:false});
 await assert.rejects(f.service.authorizeExecution(f.a,execution),/access changed/);
 await f.complete('Must not be delivered');await f.service.tick();assert.equal(f.sent.length,1);
});

test('a mention in another channel answers with the named alias, that channel’s default or the default bot',async t=>{
 const f=await fixture(t),other=await f.A.createBot({name:'Sherlock',instructions:'SHERLOCK PRIVATE',enabledTools:[]},'sherlock');
 const conversationFor=async(channelId:string,threadTs:string)=>(await f.A.query<SlackConversation>('SELECT * FROM slack_conversations WHERE id=$1',[slackHash(['T123',channelId,threadTs])]))[0];
 const complete=async(row:SlackConversation,text:string)=>{
  const thread=await f.multiplayer.thread(f.a,row.thread_id),task=await f.A.task(thread.tasks.at(-1)!.id);
  await f.A.chat(task.botId,'bot',text,{taskId:task.id});await f.A.saveTask({...task,status:'completed',finishedAt:Date.now()});
 };
 await f.service.save(f.a,{version:1,enabled:true,bots:[{botId:f.owned.id,alias:'atlas'},{botId:other.id,alias:'sherlock'}],defaultBotId:f.owned.id,channels:[{channelId:'C123',botId:f.owned.id}]});
 await f.service.receive(message('unmentioned',{channelId:'CNEW',direct:false}));
 assert.deepEqual(await f.A.query('SELECT * FROM slack_inbox'),[],'only mentions start conversations');
 const start=message('what changed today?',{channelId:'CNEW',direct:false,mention:true});
 await f.service.receive(start);await f.service.tick();
 const row=await conversationFor('CNEW',start.ts);assert.ok(row,'a mention in a channel without a default starts a conversation');
 assert.equal(row.bot_id,f.owned.id,'uses the default bot');
 await f.service.authorizeExecution(f.a,await f.A.bot((await f.A.task((await f.multiplayer.thread(f.a,row.thread_id)).tasks[0].id)).botId));
 await complete(row,'Answer in another channel');await f.service.tick();
 assert.deepEqual(f.sent.map(item=>[item.channel,item.thread]),[['CNEW',start.ts]]);assert.match(f.sent[0].text,/Answer in another channel/);
 await f.service.receive(message('and yesterday?',{channelId:'CNEW',direct:false,threadTs:start.ts}));await f.service.tick();
 assert.equal((await f.multiplayer.thread(f.a,row.thread_id)).tasks.length,2,'the thread continues without another mention');
 const named=message('sherlock look into this',{channelId:'C123',direct:false,mention:true});
 await f.service.receive(named);await f.service.tick();
 const sherlock=await conversationFor('C123',named.ts);assert.ok(sherlock,'an alias overrides the channel default');
 assert.equal(sherlock.bot_id,other.id);
 const elsewhere=message('sherlock and here',{channelId:'GPRIVATE',direct:false,mention:true});
 await f.service.receive(elsewhere);await f.service.tick();
 assert.equal((await conversationFor('GPRIVATE',elsewhere.ts))?.bot_id,other.id);
 await f.service.save(f.a,{version:2,enabled:true,bots:[{botId:f.owned.id,alias:'atlas'},{botId:other.id,alias:'sherlock'}],defaultBotId:null,channels:[]});
 const unnamed=message('who should answer?',{channelId:'CNONE',direct:false,mention:true});
 await f.service.receive(unnamed);await f.service.tick();
 assert.equal(await conversationFor('CNONE',unnamed.ts),undefined);
 assert.match(f.sent.find(item=>item.channel==='CNONE'&&item.thread===unnamed.ts)?.text??'',/atlas your request/,'without an alias or default, the reply explains how to choose');
});

test('uncertain multipart replies survive restart without repeating a send or skipping to later pages',async t=>{
 const f=await fixture(t);await f.service.receive(message('hello'));await f.service.tick();
 await f.complete(Array.from({length:70},(_,i)=>`Paragraph ${i}`).join('\n\n'));f.setUncertain(true);await f.service.tick();
 assert.equal(f.sent.length,1);assert.equal(f.sent[0].blocks?.length,50);
 assert.equal((await f.A.query<{status:string}>("SELECT status FROM slack_outbox WHERE id LIKE 'reply:%' ORDER BY id"))[0].status,'uncertain');
 f.setUncertain(false);await f.service.tick();assert.equal(f.sent.length,1);
 const replacement=new SlackService(f.tenancy,f.multiplayer,config,()=>true,f.transport);
 await replacement.tick();assert.equal(f.sent.length,1,'restart never retries unknown sends or later pages');
});

test('successful multipart replies stay ordered; manual app requests are not copied to Slack',async t=>{
 const f=await fixture(t);await f.service.receive(message('hello'));await f.service.tick();
 await f.complete(Array.from({length:70},(_,i)=>`Paragraph **${i}**`).join('\n\n'));
 for(let i=0;i<5;i++)await f.service.tick();
 assert.equal(f.sent.length,2);
 assert.deepEqual(f.sent[0].blocks?.[0],{type:'context',elements:[{type:'plain_text',text:'Atlas',emoji:true}]});
 const bold=(value:unknown):string[]=>{
  if(Array.isArray(value))return value.flatMap(bold);
  if(!value||typeof value!=='object')return [];
  const node=value as {text?:string;style?:{bold?:boolean}};
  return node.style?.bold&&node.text?[node.text]:Object.values(node).flatMap(bold);
 };
 assert.deepEqual(bold(f.sent.map(item=>item.blocks)).map(Number),Array.from({length:70},(_,i)=>i),'pages arrive in order');
 assert.match(f.sent[0].text,/^Atlas: Paragraph 0/);
 const row=await f.conversation();await f.multiplayer.message(f.a,row.thread_id,{requestId:'web-only',prompt:'From web'});
 await f.complete('Web-only answer');await f.service.tick();assert.equal(f.sent.length,2);
});

test('disconnect fences retained messages and existing workers; lost sending acknowledgements stay uncertain',async t=>{
 const f=await fixture(t);await f.service.receive(message('hello'));await f.service.tick();
 const row=await f.conversation(),thread=await f.multiplayer.thread(f.a,row.thread_id),task=await f.A.task(thread.tasks[0].id),bot=await f.A.bot(task.botId);
 await f.service.receive(message('pending',{threadTs:row.json.threadTs}));
 await f.complete('Never replay');
 // Simulate process loss after the committed sending claim.
 await f.service.repository.outgoing(f.a,'interrupted-send',{linkId:(await f.service.repository.account(f.a))!.link_id,version:1,channelId:'D123',threadTs:row.json.threadTs,text:'No receipt'});
 await f.A.query("UPDATE slack_outbox SET status='sending' WHERE id='interrupted-send'");
 const replacement=new SlackService(f.tenancy,f.multiplayer,config,()=>true,f.transport);
 await f.service.repository.unlink(f.a);await replacement.tick();
 await assert.rejects(f.service.authorizeExecution(f.a,bot),/disconnected/);
 assert.equal((await f.multiplayer.thread(f.a,row.thread_id)).tasks.length,1);
 assert.equal(f.sent.length,0);
 assert.equal((await f.A.query<{status:string}>("SELECT status FROM slack_outbox WHERE id='interrupted-send'"))[0].status,'uncertain');
 assert.equal(await f.tenancy.resolveSlackIdentity('T123','U123'),null);
});

test('schema 18 migration is explicit and forces RLS on Slack data',async t=>{
 const f=await testTenancy(t,{legacyStarters:false});
 const security=(await f.admin.query<{relrowsecurity:boolean;relforcerowsecurity:boolean}>(`SELECT relrowsecurity,relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[])`,[f.schema,SLACK_TABLES])).rows;
 assert.equal(security.length,5);assert.ok(security.every(row=>row.relrowsecurity&&row.relforcerowsecurity));
 await f.tenancy.close();await f.admin.query(`UPDATE ${f.schema}.tenant_schema SET version=17`);
 await assert.rejects(TenancyStore.open(f.runtimeUrl,{schema:f.schema}),/explicit migration/);
 await migrateTenancy(f.adminUrl,{schema:f.schema,runtimeRole:f.role});
 const reopened=await TenancyStore.open(f.runtimeUrl,{schema:f.schema});t.after(()=>reopened.close());
 assert.equal((await f.admin.query(`SELECT version FROM ${f.schema}.tenant_schema`)).rows[0].version,20);
});

test('a second linked user cannot take over another user’s Slack thread',async t=>{
 const f=await fixture(t),start=message('Alice request',{channelId:'C123',direct:false,mention:true});
 await f.service.receive(start);await f.service.tick();
 const first=await f.conversation();
 const owned=await f.B.createBot({name:'Bob bot',instructions:'BOB PRIVATE'},'bob-bot');
 const code=await f.service.beginLink(f.b);
 await f.service.receive(message(`link ${code.code}`,{userId:'UBOB',channelId:'DBOB'}));
 await f.service.save(f.b,{version:0,enabled:true,bots:[{botId:owned.id,alias:'bob'}],defaultBotId:owned.id,channels:[{channelId:'C123',botId:owned.id}]});
 const other=new SlackService(f.tenancy,f.multiplayer,config,()=>true,{verify:async()=>{},photo:async()=>null,send:async()=>{}});
 await other.receive(message('Bob attempts same thread',{userId:'UBOB',channelId:'C123',direct:false,mention:true,threadTs:start.ts}));
 await other.tick();
 assert.equal((await f.B.tasks()).length,0,'failed binding rolls back task admission');
 assert.deepEqual(await f.B.query('SELECT * FROM slack_conversations'),[]);
 assert.equal((await f.multiplayer.thread(f.a,first.thread_id)).tasks.length,1);
 await assert.rejects(f.multiplayer.thread(f.b,first.thread_id));
 await other.receive(message('Bob starts own thread',{userId:'UBOB',channelId:'C123',direct:false,mention:true}));
 await other.tick();
 assert.equal((await f.B.tasks()).length,1);
 const [second]=await f.B.query<SlackConversation>('SELECT * FROM slack_conversations');
 assert.notEqual(second.thread_id,first.thread_id);
 assert.doesNotMatch(JSON.stringify(await f.multiplayer.thread(f.b,second.thread_id)),/Alice request|OWNER PRIVATE|BOB PRIVATE/);
});

test('Slack identity lookup works with a non-superuser migration owner under forced RLS',async t=>{
 const f=await testTenancy(t,{legacyStarters:false});
 const {randomBytes}=await import('node:crypto');
 const {provisionIdentity}=await import('../src/tenancy/admin.ts');
 const suffix=randomBytes(6).toString('hex'),schema=`slack_managed_${suffix}`,owner=`slack_owner_${suffix}`,password=randomBytes(32).toString('hex');
 const database=(await f.admin.query<{name:string}>('SELECT current_database() AS name')).rows[0].name;
 assert.match(database,/^[a-zA-Z0-9_]+$/);
 await f.admin.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOINHERIT`);
 await f.admin.query(`GRANT CREATE ON DATABASE "${database}" TO ${owner}`);
 const u=new URL(f.adminUrl);u.username=owner;u.password=password;
 let tenancy:TenancyStore|undefined;
 try {
  await migrateTenancy(u.href,{schema,runtimeRole:f.role});
  const scope=await provisionIdentity(u.href,{schema,issuer:'https://example.test',subject:'managed-owner-test'});
  tenancy=await TenancyStore.open(f.runtimeUrl,{schema});
  const repository=new SlackRepository(tenancy),code=await repository.beginLink(scope);
  await repository.finishLink(message(`link ${code.code}`));
  assert.deepEqual(await tenancy.resolveSlackIdentity('T123','U123'),scope);
  assert.deepEqual(await tenancy.scopedStore(f.b.workspaceId).query('SELECT * FROM slack_accounts'),[],'runtime still cannot read another workspace account');
  await f.admin.query(`UPDATE ${schema}.tenant_memberships SET active=false`);
  assert.equal(await tenancy.resolveSlackIdentity('T123','U123'),null);
 } finally {
  await tenancy?.close();
  await f.admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await f.admin.query(`REVOKE CREATE ON DATABASE "${database}" FROM ${owner}`);
  await f.admin.query(`DROP ROLE ${owner}`);
 }
});

test('replies already in the outbox under an older page format are never sent again',async t=>{
 const f=await fixture(t);await f.service.receive(message('hello'));await f.service.tick();
 await f.complete('Delivered once');await f.service.tick();assert.equal(f.sent.length,1);
 await f.A.query("UPDATE slack_outbox SET id=id || ':legacy' WHERE id LIKE 'reply:%'");
 for(let i=0;i<3;i++)await f.service.tick();
 assert.equal(f.sent.length,1,'a re-paged id must not resend a delivered reply');
});
