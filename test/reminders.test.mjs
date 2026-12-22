import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import pg from 'pg';
import {testStore} from './database.mjs';
import {testTenancy} from './tenancy-database.mjs';
import {Store} from '../src/store.ts';
import {ReminderService} from '../src/reminders/service.ts';
import {normalizeReminder} from '../shared/contracts/reminder.ts';
import {Lab} from '../src/lab.ts';
import {createApp} from '../src/server.ts';
import {executeBotTask} from '../src/task-worker.ts';
import {migrateTenancy} from '../src/tenancy/schema.ts';
import {TenancyStore} from '../src/tenancy/store.ts';

const start=Date.parse('2026-11-10T20:41:00Z');
const input={message:'Say hello to Maker',delaySeconds:300,timeZone:'Europe/Paris'};
const create=service=>service.operate('scout','create',input,{requestId:'create'});

test('reminder timing uses server time, explicit offsets and validated fields',()=>{
 assert.equal(normalizeReminder(input,undefined,{now:start}).dueAt,'2026-11-10T20:46:00.000Z');
 assert.equal(normalizeReminder({message:'Hello',dueAt:'2026-11-10T21:46:00+01:00'},undefined,{now:start}).dueAt,'2026-11-10T20:46:00.000Z');
 for(const patch of [{delaySeconds:0},{delaySeconds:1.5},{message:''},{message:'x'.repeat(2001)},{timeZone:'Wrong/Zone'},{dueAt:'2026-11-10T21:46:00'},{dueAt:'2026-11-09T20:46:00Z',delaySeconds:undefined},{status:'delivered'},{authorization:{}}])assert.throws(()=>normalizeReminder({...input,...patch},undefined,{now:start}));
});

test('reminders persist across a database reopen and deliver once after downtime, without tasks or routines',async()=>{
 const store=await testStore('reminder-reopen');let now=start;
 const service=new ReminderService(store,{now:()=>now});const first=await create(service);
 now+=60_000;assert.deepEqual(await create(service),first,'a relative-time retry cannot move the due time');
 await assert.rejects(service.operate('scout','create',{...input,message:'Changed'},{requestId:'create'}),/different input/);
 await service.tick();assert.equal((await store.chats('scout')).length,0);
 const [{schema}]=await store.query('SELECT current_schema() AS schema');await store.close();
 const reopened=await Store.open(process.env.TEST_DATABASE_URL,{schema});
 try{
  const recovered=new ReminderService(reopened,{now:()=>start+3600_000});
  const results=await Promise.all([recovered.tick(),recovered.tick()]);assert.equal(results.reduce((n,r)=>n+r.delivered,0),1);
  const messages=await reopened.chats('scout');assert.equal(messages.length,1);assert.equal(messages[0].content,'Reminder: Say hello to Maker');assert.equal(messages[0].kind,'assistant');
  assert.equal((await recovered.list('scout')).reminders[0].status,'delivered');
  assert.equal((await reopened.tasks()).length,0);assert.equal((await reopened.desktops()).length,0);assert.equal((await reopened.query('SELECT id FROM routines')).length,0);
 }finally{await reopened.close();}
});

test('delivery rolls back both the chat message and status if persistence fails',async()=>{
 const store=await testStore(),service=new ReminderService(store,{now:()=>start});await create(service);
 service.now=()=>start+300_000;const save=service.save.bind(service);service.save=async()=>{throw new Error('simulated storage failure');};
 await assert.rejects(service.tick(),/simulated storage failure/);assert.equal((await store.chats('scout')).length,0);
 assert.equal((await service.list('scout')).reminders[0].status,'pending');
 service.save=save;assert.equal((await service.tick()).delivered,1);assert.equal((await service.tick()).delivered,0);
});

test('row locks prevent competing database connections from delivering the same reminder',async()=>{
 const store=await testStore(),service=new ReminderService(store,{now:()=>start});await create(service);
 const [{schema}]=await store.query('SELECT current_schema() AS schema');
 const client=new pg.Client({connectionString:process.env.TEST_DATABASE_URL,options:`-c search_path=${schema}`});await client.connect();
 const second=new Store(client),other=new ReminderService(second,{now:()=>start+300_000});service.now=other.now;
 try{const results=await Promise.all([service.tick(),other.tick()]);assert.equal(results.reduce((n,r)=>n+r.delivered,0),1);assert.equal((await store.chats('scout')).length,1);}finally{await second.close();}
});

test('edits and cancellation are versioned, bot-scoped and never revive delivered reminders',async()=>{
 const store=await testStore();let now=start;const service=new ReminderService(store,{now:()=>now});
 const {reminder}=await create(service);
 await assert.rejects(service.operate('maker','cancel',{id:reminder.id,version:1},{requestId:'cross'}),/not found/);
 const updated=await service.operate('scout','update',{id:reminder.id,version:1,delaySeconds:600},{requestId:'edit'});
 await assert.rejects(service.operate('scout','cancel',{id:reminder.id,version:1},{requestId:'stale'}),{code:'reminder_version_conflict'});
 now+=300_000;assert.equal((await service.tick()).delivered,0);
 const cancel=()=>service.operate('scout','cancel',{id:reminder.id,version:updated.reminder.version},{requestId:'cancel'});
 assert.deepEqual(await cancel(),await cancel());now+=600_000;assert.equal((await service.tick()).delivered,0);
 assert.equal((await create(service)).reminder.id,reminder.id);assert.equal((await service.list('scout')).reminders[0].status,'cancelled');
 const next=await service.operate('scout','create',input,{requestId:'next'});now+=300_000;await service.tick();
 await assert.rejects(service.operate('scout','update',{id:next.reminder.id,version:1,message:'Again'},{requestId:'late'}),{code:'reminder_version_conflict'});
});

test('bot creates reminders through the normal worker, respecting task fences without computer or routine gates',async t=>{
 const store=await testStore();let now=start;
 const lab=await Lab.open(store,{agentConfigured:true},{reminderNow:()=>now,dispatch:async()=> 'run',terminate:async()=>{}});t.after(()=>lab.close());
 const task=await lab.submit('scout','Remind me to say hello to Maker in five minutes');await lab.pump('scout');const dispatched=await store.task(task.id);let turn=0;
 const methods={claim:'claimRun',context:'taskContext',event:'taskEvent',tool:'taskTool',finish:'finishRun'};
 await executeBotTask({taskId:task.id,attemptId:dispatched.attemptId,request:(op,args)=>lab[methods[op]](task.id,args),modelRequest:async()=>turn++===0?{stop_reason:'tool_use',content:[{type:'tool_use',id:'create',name:'create_reminder',input}]}:{stop_reason:'end_turn',content:[{type:'text',text:'Reminder set for 21:46 Paris time.'}]}});
 assert.equal((await lab.reminders.list('scout')).reminders.length,1);assert.equal((await store.task(task.id)).status,'completed');assert.equal(lab.sessions.size,0);
 await assert.rejects(lab.taskTool(task.id,{attemptId:dispatched.attemptId,executionId:'old',name:'create_reminder',args:input,callId:'late',epoch:0}));
 assert.equal(lab.routines.automaticRunsEnabled,false);now+=300_000;lab.config.executionEnabled=false;await lab.reminders.tick();
 assert.equal((await store.chats('scout')).filter(c=>c.reminderId).length,1);assert.equal((await store.tasks()).length,1);
 const root=await store.createTask('scout','Scheduled work');await store.saveTask({...root,routine:{kind:'scheduled'}});
 const child=await store.createTask('maker','Create reminder',{parentId:root.id});
 await assert.rejects(lab.reminders.operate('maker','create',input,{requestId:'child',sourceTaskId:child.id}),/Scheduled work/);
});

test('reminder HTTP controls require sign-in, same origin and current version; creation remains conversational',async t=>{
 const store=await testStore(),config={port:0,password:'fixture-password',bridgeSecret:'b'.repeat(40),seconds:600,agentConfigured:true};
 const app=await createApp(config,{dispatch:async()=> 'run',terminate:async()=>{}},store);t.after(()=>app.close());app.server.listen(0,'127.0.0.1');await once(app.server,'listening');config.port=app.server.address().port;
 const base=`http://127.0.0.1:${config.port}`,path='/api/bots/scout/reminders';
 const post=(path,body,headers={})=>fetch(base+path,{method:'POST',headers:{Origin:base,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 assert.equal((await fetch(base+path)).status,401);
 const login=await post('/login',{password:config.password}),headers={Cookie:login.headers.get('set-cookie').split(';')[0]};
 const {reminder}=await create(app.lab.reminders),url=`${path}/${reminder.id}/cancel`;
 assert.equal((await (await fetch(base+path,{headers})).json()).reminders.length,1);
 assert.equal((await post(path,input,headers)).status,404);
 assert.equal((await post(url,{},headers)).status,400);
 assert.equal((await post(url,{version:1,requestId:'cancel'},{...headers,Origin:'https://evil.example'})).status,403);
 assert.equal((await post(url,{version:1,requestId:'cancel'},headers)).status,200);
 assert.equal((await post(url,{version:1,requestId:'cancel'},headers)).status,200);
 assert.equal((await post(url,{version:1,requestId:'other'},headers)).status,409);
 assert.equal((await store.tasks()).length,0);assert.equal(app.lab.sessions.size,0);
});

test('app timer delivers with no browser, disabled model execution and blocked desktop scheduler',async t=>{
 const store=await testStore(),config={port:0,password:'fixture-password',bridgeSecret:'b'.repeat(40),seconds:600,agentConfigured:false,executionEnabled:false};
 let now=start,release;
 const app=await createApp(config,{reminderNow:()=>now,dispatch:async()=>{throw new Error('No dispatch expected');},terminate:async()=>{}},store);
 t.after(async()=>{release?.();await app.close();});
 // Simulate a desktop cleanup or dispatch that has not returned yet.
 const blocked=new Promise(resolve=>{release=resolve;});app.lab.tick=()=>blocked;
 await create(app.lab.reminders);now+=300_000;
 const deadline=Date.now()+5000;
 while(!(await store.chats('scout')).length&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50));
 assert.equal((await store.chats('scout')).length,1);assert.equal((await store.tasks()).length,0);assert.equal(app.lab.sessions.size,0);
});

test('deleting a bot cancels its reminders without preventing another bot’s delivery',async t=>{
 const store=await testStore();let now=start;
 const lab=await Lab.open(store,{agentConfigured:true},{reminderNow:()=>now,dispatch:async()=> 'run',terminate:async()=>{}});t.after(()=>lab.close());
 await create(lab.reminders);await lab.reminders.operate('maker','create',input,{requestId:'maker'});
 await lab.deleteBot('scout');now+=300_000;assert.equal((await lab.reminders.tick()).delivered,1);
 assert.equal((await store.chats('scout')).length,0);assert.equal((await store.chats('maker')).length,1);
 assert((await store.query("SELECT status FROM reminders WHERE bot_id='scout'")).every(row=>row.status==='cancelled'),'deleted bot has no pending reminders');
});

test('tenant reminder isolation, revocation and v3 migration preserve other data',async t=>{
 const db=await testTenancy(t),[a]=await db.A.bots(),[b]=await db.B.bots();let now=start;
 const A=new ReminderService(db.A,{authorization:db.a,now:()=>now}),B=new ReminderService(db.B,{authorization:db.b,now:()=>now});
 const first=await A.operate(a.id,'create',input,{requestId:'same'});await B.operate(b.id,'create',input,{requestId:'same'});
 assert.equal((await B.list(b.id)).reminders.length,1);await assert.rejects(B.operate(b.id,'cancel',{id:first.reminder.id,version:1},{requestId:'cross'}),/not found/);
 assert.equal((await db.B.query('SELECT id FROM reminders WHERE id=$1',[first.reminder.id])).length,0);
 await db.revoke(db.a);now+=300_000;await assert.rejects(A.tick(),/access denied/);assert.equal((await B.tick()).delivered,1);
 assert.equal((await db.A.chats(a.id)).length,0);assert.equal((await db.B.chats(b.id)).length,1);
 await db.tenancy.close();await db.admin.query(`DROP TABLE ${db.schema}.notification_presence,${db.schema}.notification_outbox,${db.schema}.notification_installations,${db.schema}.workspace_model_settings,${db.schema}.reminder_requests,${db.schema}.reminders,${db.schema}.bot_files,${db.schema}.bot_sandbox_bindings,${db.schema}.bot_credential_operations,${db.schema}.result_outbox,${db.schema}.bot_secret_requests,${db.schema}.bot_vault_secrets,${db.schema}.recovery_payloads`);await db.admin.query(`UPDATE ${db.schema}.tenant_schema SET version=3`);
 await assert.rejects(TenancyStore.open(db.runtimeUrl,{schema:db.schema}),/explicit migration/);
 await migrateTenancy(db.adminUrl,{schema:db.schema,runtimeRole:db.role});await migrateTenancy(db.adminUrl,{schema:db.schema,runtimeRole:db.role});
 const fresh=await TenancyStore.open(db.runtimeUrl,{schema:db.schema});try{assert.equal((await fresh.scopedStore(db.b.workspaceId).chats(b.id)).length,1);}finally{await fresh.close();}
});
