import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {testStore} from './database.mjs';
import {testTenancy} from './tenancy-database.mjs';
import {RoutineService} from '../src/routines/service.ts';
import {normalizeRoutine} from '../shared/contracts/routine.ts';
import {migrateTenancy} from '../src/tenancy/schema.ts';
import {TenancyStore} from '../src/tenancy/store.ts';
import {Lab} from '../src/lab.ts';
import {createApp} from '../src/server.ts';
import {executeBotTask} from '../src/task-worker.ts';

const template={name:'Morning updates',prompt:'Summarize my project updates.',expression:'0 9 * * 1-5',timeZone:'Europe/Paris'};
function fixture(store,{at='2026-11-10T07:59:00Z',...options}={}){
 let now=Date.parse(at);const service=new RoutineService(store,{now:()=>now,...options});
 return {service,setTime:value=>{now=Date.parse(value)}};
}
const budget={dailyLimitMicros:5_000_000,timeZone:'Europe/Paris',enforced:true,rateVersion:'test-v1'};
const quote=({now})=>({enforced:true,rateVersion:'test-v1',maxCostMicros:2_000_000,maxDurationSeconds:600,validUntil:now+600_000});
const enabled={automatic:true,budgetPolicy:budget,budgetQuote:quote};
const create=(service,args=template,requestId='create')=>service.operate('scout','create',args,{requestId});

test('routine validation matches runnable prompt limits and rejects privilege/config injection',()=>{
 assert.equal(normalizeRoutine(template).misfire,'skip');
 for(const patch of [{prompt:'x'.repeat(8001)},{prompt:'hello\0'},{budget:{enforced:true}},{authorization:{}},{timeZone:'Bad/Zone'},{expression:'0 0 9 * * *'},{enabled:'true'}])assert.throws(()=>normalizeRoutine({...template,...patch}));
});

test('routine creation, edits and controls are durable and idempotent without compute',async()=>{
 const store=await testStore(),{service}=fixture(store);
 const {routine}=await create(service);assert.equal(routine.nextRunAt,'2026-11-10T08:00:00.000Z');
 assert.deepEqual(await create(service),await create(service));
 await assert.rejects(create(service,{...template,name:'Changed'}),/different input/);
 await assert.rejects(service.operate('maker','pause',{id:routine.id},{requestId:'foreign'}),/not found/);
 const paused=await service.operate('scout','pause',{id:routine.id},{requestId:'pause'});
 assert.equal(paused.routine.enabled,false);assert.equal(paused.routine.nextRunAt,null);
 const updated=await service.operate('scout','update',{id:routine.id,prompt:'Another task',expression:'15 10 * * *'},{requestId:'edit'});
 assert.equal(updated.routine.scheduleVersion,3);
 const resumed=await service.operate('scout','resume',{id:routine.id},{requestId:'resume'});
 assert.equal(resumed.routine.nextRunAt,'2026-11-10T09:15:00.000Z');
 assert.equal((await service.list('scout')).routines[0].prompt,'Another task');
 assert.equal((await store.tasks()).length,0);assert.equal((await store.desktops()).length,0);
 await service.operate('scout','delete',{id:routine.id},{requestId:'delete'});
 assert.equal((await service.list('scout')).routines.length,0);
 assert.deepEqual(await service.operate('scout','delete',{id:routine.id},{requestId:'delete'}),await service.operate('scout','delete',{id:routine.id},{requestId:'delete'}));
 assert.equal((await create(service)).routine.id,routine.id,'late create replay cannot recreate deleted routine');
});

test('explicit enforced budget fails closed without a quote; manual run remains available',async()=>{
 const store=await testStore(),{service,setTime}=fixture(store,{automatic:true,budgetPolicy:budget});
 const {routine}=await create(service);setTime('2026-11-10T08:00:00Z');
 assert.deepEqual(await service.tick(),{automaticRunsEnabled:false,processed:0});assert.equal((await store.tasks()).length,0);
 const first=await service.operate('scout','run',{id:routine.id},{requestId:'run'});
 const replay=await service.operate('scout','run',{id:routine.id},{requestId:'run'});
 assert.equal(first.occurrence.taskId,replay.occurrence.taskId);assert.equal((await store.tasks()).length,1);
 assert.equal((await service.get('scout',routine.id)).nextRunAt,routine.nextRunAt);
 const overlap=await service.operate('scout','run',{id:routine.id},{requestId:'run2'});
 assert.equal(overlap.occurrence.reason,'skipped_overlap');
 const task=await store.task(first.occurrence.taskId);await store.saveTask({...task,status:'interrupted'});
 assert.equal((await service.operate('scout','run',{id:routine.id},{requestId:'run3'})).occurrence.reason,'prior_run_needs_attention');
});

test('duplicate ticks atomically enqueue one occurrence, reserve budget and retain immutable history across edits',async()=>{
 const store=await testStore(),{service,setTime}=fixture(store,enabled);const {routine}=await create(service);
 setTime('2026-11-10T08:00:00Z');await Promise.all([service.tick(),service.tick(),service.tick()]);
 const [task]=await store.tasks();assert.ok(task);assert.equal((await store.tasks()).length,1);
 const history=await service.history(routine);assert.equal(history.length,1);assert.equal(history[0].status,'queued');assert.equal(history[0].budgetReservation,undefined);
 const saved=(await store.query('SELECT json FROM routine_occurrences'))[0].json;assert.equal(saved.budgetReservation.amountMicros,2_000_000);
 await service.operate('scout','update',{id:routine.id,expression:'1 9 * * 1-5'},{requestId:'edit'});
 assert.equal((await store.task(task.id)).status,'cancelled');assert.equal((await service.history(routine))[0].scheduleVersion,1);
 setTime('2026-11-10T08:01:00Z');await service.tick();assert.equal((await store.tasks()).length,2);
 const second=(await store.tasks())[1];await store.saveTask({...second,status:'completed'});
 await service.operate('scout','update',{id:routine.id,expression:'2 9 * * 1-5'},{requestId:'edit2'});
 setTime('2026-11-10T08:02:00Z');await service.tick();assert.equal((await store.tasks()).length,2);
 assert.equal((await service.history(routine))[0].reason,'daily_budget_exhausted','unknown and cancelled reservations are not refunded');
});

test('pause/delete cancel only queued scheduled work, and leave running/manual work intact',async()=>{
 const store=await testStore(),{service,setTime}=fixture(store,enabled);const {routine}=await create(service);
 setTime('2026-11-10T08:00:00Z');await service.tick();const task=(await store.tasks())[0];
 await store.saveTask({...task,status:'running',attemptId:'a',executionId:'e'});
 await service.operate('scout','pause',{id:routine.id},{requestId:'pause'});
 assert.equal((await store.task(task.id)).status,'running');
 await service.operate('scout','delete',{id:routine.id},{requestId:'delete'});
 assert.equal((await store.task(task.id)).status,'running');assert.equal((await service.history(routine)).length,1);
});

test('restart misfires skip by default and run_latest enqueues only one bounded catch-up',async()=>{
 const store=await testStore(),f=fixture(store,{...enabled,at:'2026-11-09T07:59:00Z'});
 const {routine}=await create(f.service,{...template,expression:'* * * * *'});f.setTime('2026-11-10T07:59:50Z');
 await f.service.tick();assert.equal((await store.tasks()).length,1,'only latest within grace may run');
 assert.equal((await f.service.history(routine)).length,2,'older downtime is summarized rather than replayed');
 const store2=await testStore(),g=fixture(store2,{...enabled,at:'2026-11-09T07:59:00Z'});
 const other=await create(g.service,{...template,misfire:'run_latest'});g.setTime('2026-11-10T07:00:00Z');await g.service.tick();
 assert.equal((await store2.tasks()).length,1);assert.equal((await g.service.history(other.routine))[0].scheduledAt,'2026-11-09T08:00:00.000Z');
 const store3=await testStore(),h=fixture(store3,{...enabled,at:'2026-11-09T07:59:00Z'});
 await create(h.service);h.setTime('2026-11-10T07:00:00Z');await h.service.tick();assert.equal((await store3.tasks()).length,0);
});

test('scheduler and preview share DST skip/fold semantics and unique local occurrence identity',async()=>{
 const store=await testStore(),f=fixture(store,{...enabled,at:'2026-10-24T22:00:00Z'});
 const {routine}=await create(f.service,{...template,expression:'30 2 * * *'});
 assert.equal(routine.nextRunAt,'2026-10-25T00:30:00.000Z');f.setTime('2026-10-25T00:30:00Z');await f.service.tick();
 f.setTime('2026-10-25T01:30:00Z');await f.service.tick();assert.equal((await store.tasks()).length,1);
 assert.equal((await f.service.get('scout',routine.id)).nextRunAt,'2026-10-26T01:30:00.000Z');
 f.setTime('2026-03-28T22:00:00Z');assert.equal(f.service.preview({expression:'30 2 * * *',timeZone:'Europe/Paris'}).occurrences[0].scheduledAt,'2026-03-30T00:30:00.000Z');
});

test('configuration/authorization changes prevent unattended enqueue and queued task execution',async()=>{
 const store=await testStore();let version=1;
 const f=fixture(store,{...enabled,context:async()=>({configuration:{version}})});const {routine}=await create(f.service);
 version=2;f.setTime('2026-11-10T08:00:00Z');await f.service.tick();assert.equal((await store.tasks()).length,0);
 assert.equal((await f.service.history(routine))[0].reason,'configuration_changed');
 await f.service.operate('scout','update',{id:routine.id,expression:'1 9 * * *'},{requestId:'edit'});f.setTime('2026-11-10T08:01:00Z');await f.service.tick();
 const [task]=await store.tasks();version=3;await assert.rejects(f.service.authorizeTask(task),/configuration changed/);
});

test('bot routine tools fence task/attempt/epoch, deduplicate calls and forbid unattended descendants',async t=>{
 const store=await testStore(),lab=await Lab.open(store,{agentConfigured:true},{dispatch:async()=> 'run',terminate:async()=>{}});t.after(()=>lab.close());
 const task=await lab.submit('scout','Schedule updates');await lab.pump('scout');const claimed=await store.task(task.id);
 const fence={attemptId:claimed.attemptId,executionId:'e'};await lab.claimRun(task.id,fence);
 const call={...fence,name:'create_routine',args:template,callId:'create',epoch:0};
 const first=await lab.taskTool(task.id,call);assert.equal((await lab.taskTool(task.id,call)).routine.id,first.routine.id);
 await assert.rejects(lab.taskTool(task.id,{...call,args:{...template,name:'Changed'}}),/different input/);
 await assert.rejects(lab.taskTool(task.id,{...call,executionId:'old'}),/no longer owns/);
 assert.equal((await store.desktops()).length,0);
 await store.saveTask({...await store.task(task.id),routine:{kind:'scheduled'}});
 const child=await store.createTask('maker','Change schedules',{parentId:task.id});
 await assert.rejects(lab.routines.operate('maker','create',template,{requestId:'child',sourceTaskId:child.id}),/Scheduled work/);
});

test('routine model tools work through the normal worker without a computer',async t=>{
 const store=await testStore(),lab=await Lab.open(store,{agentConfigured:true},{dispatch:async()=> 'run',terminate:async()=>{}});t.after(()=>lab.close());
 const task=await lab.submit('scout','Every weekday at 9 Paris time summarize my project updates');await lab.pump('scout');const dispatched=await store.task(task.id);let turn=0;
 const methods={claim:'claimRun',context:'taskContext',event:'taskEvent',tool:'taskTool',finish:'finishRun'};
 await executeBotTask({taskId:task.id,attemptId:dispatched.attemptId,request:(op,input)=>lab[methods[op]](task.id,input),modelRequest:async(messages,state)=>{
   assert.equal(state.routines.automaticRunsEnabled,false);
   return turn++===0?{stop_reason:'tool_use',content:[{type:'tool_use',id:'create',name:'create_routine',input:template}]}:{stop_reason:'end_turn',content:[{type:'text',text:'Schedule saved. Automatic runs are not active yet.'}]};
 }});
 assert.equal((await lab.routines.list('scout')).routines.length,1);assert.equal((await store.task(task.id)).status,'completed');assert.equal(lab.sessions.size,0);
});

test('routine HTTP controls require authentication, origin and stable request IDs; management starts no work',async t=>{
 const store=await testStore(),config={port:0,password:'fixture-password',bridgeSecret:'b'.repeat(40),seconds:600,agentConfigured:true};
 const app=await createApp(config,{dispatch:async()=> 'run',terminate:async()=>{}},store);t.after(()=>app.close());app.server.listen(0,'127.0.0.1');await once(app.server,'listening');config.port=app.server.address().port;
 const base=`http://127.0.0.1:${config.port}`,path='/api/bots/scout/routines';
 const post=(path,body,headers={})=>fetch(base+path,{method:'POST',headers:{Origin:base,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 assert.equal((await fetch(base+path)).status,401);
 const login=await post('/login',{password:config.password}),cookie=login.headers.get('set-cookie').split(';')[0],headers={Cookie:cookie};
 const {routine}=await create(app.lab.routines);
 assert.equal((await fetch(base+path,{headers})).status,200);
 const state=await (await fetch(base+path,{headers})).json();assert.equal(state.routines.length,1);assert.equal(state.automaticRunsEnabled,false);
 assert.equal(state.budget,undefined,'an unenforced dollar cap must not be advertised');
 assert.equal((await post(`${path}/${routine.id}/pause`,{},headers)).status,400);
 assert.equal((await post(`${path}/${routine.id}/pause`,{requestId:'pause'},{...headers,Origin:'https://evil.example'})).status,403);
 assert.equal((await post(`${path}/${routine.id}/pause`,{requestId:'pause'},headers)).status,200);
 assert.equal((await post(`${path}/preview`,{expression:'0 9 * * *',timeZone:'Europe/Paris'},headers)).status,200);
 assert.equal((await store.tasks()).length,0);assert.equal(app.lab.sessions.size,0);
 const run=await (await post(`${path}/${routine.id}/run`,{requestId:'run'},headers)).json();
 const task=await store.task(run.occurrence.taskId);await store.saveTask({...task,status:'interrupted'});
 assert.equal((await post(`/api/tasks/${task.id}/cancel`,{},headers)).status,200);assert.equal((await store.task(task.id)).status,'cancelled');
});

test('tenant routine tables enforce RLS, foreign keys and revocation; v1 upgrade preserves existing data',async t=>{
 const db=await testTenancy(t),[a]=await db.A.bots(),[b]=await db.B.bots();
 const A=new RoutineService(db.A,{context:async()=>({authorization:db.a})}),B=new RoutineService(db.B,{context:async()=>({authorization:db.b})});
 const {routine}=await A.operate(a.id,'create',template,{requestId:'same'});
 const other=await B.operate(b.id,'create',template,{requestId:'same'});assert.notEqual(other.routine.id,routine.id);
 assert.equal((await B.list(b.id)).routines.length,1);
 await assert.rejects(B.operate(b.id,'pause',{id:routine.id},{requestId:'cross'}),/not found/);
 await assert.rejects(db.B.query('INSERT INTO routine_occurrences(id,routine_id,schedule_version,kind,scheduled_at,local_time,json) VALUES ($1,$2,1,\'manual\',now(),\'local\',$3)',['foreign',routine.id,{id:'foreign',routineId:routine.id}]),/Workspace data operation failed/);
 await db.revoke(db.a);await assert.rejects(A.list(a.id),/access denied/);
 // Rehearse the explicit v1-to-current path on this disposable schema only.
 await db.tenancy.close();
 await db.admin.query(`DROP TABLE ${db.schema}.notification_presence,${db.schema}.notification_outbox,${db.schema}.notification_installations,${db.schema}.workspace_model_settings,${db.schema}.routine_requests,${db.schema}.routine_occurrences,${db.schema}.routines,${db.schema}.note_requests,${db.schema}.bot_notes,${db.schema}.reminder_requests,${db.schema}.reminders,${db.schema}.bot_files,${db.schema}.bot_sandbox_bindings,${db.schema}.bot_credential_operations,${db.schema}.result_outbox,${db.schema}.bot_secret_requests,${db.schema}.bot_vault_secrets,${db.schema}.recovery_payloads`);
 await db.admin.query(`UPDATE ${db.schema}.tenant_schema SET version=1`);
 await assert.rejects(TenancyStore.open(db.runtimeUrl,{schema:db.schema}),/explicit migration/);
 await migrateTenancy(db.adminUrl,{schema:db.schema,runtimeRole:db.role});
 await migrateTenancy(db.adminUrl,{schema:db.schema,runtimeRole:db.role});
 const fresh=await TenancyStore.open(db.runtimeUrl,{schema:db.schema});t.after(()=>fresh.close());
 const scoped=fresh.scopedStore(db.b.workspaceId);assert.equal((await scoped.bots())[0].name,b.name);
 const service=new RoutineService(scoped,{context:async()=>({authorization:db.b})});assert.equal((await service.list(b.id)).routines.length,0);
 await fresh.close();
});
