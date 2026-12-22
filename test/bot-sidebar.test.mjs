import { BOT_DEFAULTS } from '../src/store.ts';
import test from 'node:test';
import {once} from 'node:events';
import {createApp} from '../src/server.ts';
import assert from 'node:assert/strict';
import {testStore} from './database.mjs';
import {Lab} from '../src/lab.ts';
import {ConnectionRepository} from '../src/connections/repository.ts';
import {testTenancy} from './tenancy-database.mjs';

async function setup(deps={}){
 const store=await testStore(),terminated=[];
 const lab=await Lab.open(store,{publicUrl:'https://example.test',seconds:600,agentConfigured:true},{dispatch:async()=> 'test-run',terminate:async id=>terminated.push(id),...deps});
 return {store,lab,terminated};
}
test('sidebar patches persist independently and renaming preserves instructions and tool permissions',async()=>{
 const {store}=await setup();
 await store.updateBotProfile('scout',{name:'Scout',instructions:'Keep these instructions'});
 await store.updateBotSidebar('scout',{pinned:true,section:' Product ',unread:true});
 await store.updateBotSidebar('scout',{hidden:true});
 const bot=await store.updateBotSidebar('scout',{name:' Research '});
 assert.equal(bot.name,'Research');assert.equal(bot.instructions,'Keep these instructions');assert(bot.enabledTools.length);
 assert.equal(bot.sidebar.pinned,true);assert.equal(bot.sidebar.hidden,true);assert.equal(bot.sidebar.unread,true);assert.equal(bot.sidebar.section,'Product');
 for(const invalid of [{hidden:'true'},{section:'x'.repeat(41)},{name:' '},{enabledTools:[]},null,[],{}])await assert.rejects(store.updateBotSidebar('scout',invalid));
 assert.equal((await store.bot('scout')).name,'Research');
});
test('delete cancels active work, terminates all sandboxes and purges private data without changing shared artifacts or handoffs',async()=>{
 const {store,lab,terminated}=await setup();
 const connections=await new ConnectionRepository(store).init();
 await connections.saveConnection({id:'shared',pluginId:'test',definitionId:'test',name:'Shared',endpoint:'https://example.com/mcp',authProfile:'none',createdAt:1,version:1,status:'connected'});
 await connections.grant('shared','scout',{tools:[],allowWrites:false});await connections.grant('shared','maker',{tools:[],allowWrites:false});
 const parent=await store.createTask('scout','PRIVATE_PROMPT',{requestId:'private-task'});
 const child=await store.createTask('maker','Shared handoff',{parentId:parent.id});
 const active=await store.saveTask({...parent,status:'running',attemptId:'old-attempt',executionId:'old-worker'});
 const artifact=await store.saveArtifact({name:'keep.txt',content:'Immutable shared file',botId:'scout',taskId:parent.id});
 await store.saveReceipt(parent.id,'tool',{private:'PRIVATE_RECEIPT'});
 await store.query('INSERT INTO bot_notes(id,bot_id,json) VALUES ($1,$2,$3)',['private-note','scout',{id:'private-note',botId:'scout',content:'PRIVATE_NOTE'}]);
 await store.query('INSERT INTO note_requests(id,bot_id,json) VALUES ($1,$2,$3)',['private-note-request','scout',{content:'PRIVATE_NOTE'}]);
 const reminder=await lab.reminders.operate('scout','create',{message:'PRIVATE_REMINDER',dueAt:new Date(Date.now()+60000).toISOString()},{requestId:'private-reminder'});
 const routine=(await lab.routines.operate('scout','create',{name:'Private routine',prompt:'PRIVATE_ROUTINE',expression:'0 9 * * *',timeZone:'Europe/Paris',enabled:false},{requestId:'private-routine'})).routine;
 const s=await lab.start('scout');s.sandboxId='sbx-private';s.status='ready';s.activeTaskId=parent.id;s.agentBusy=true;await store.saveDesktop(s);
 const epoch=s.epoch;
 await lab.deleteBot('scout');
 assert.deepEqual(terminated,['sbx-private']);assert(s.epoch>epoch);assert.equal(s.stopped,true);
 await assert.rejects(store.bot('scout'),/not found/);assert.equal((await lab.state()).bots.length,BOT_DEFAULTS.length-1);
 for(const table of ['chats','events','bot_skills','bot_notes','note_requests','reminders','reminder_requests','routine_requests','desktops','bot_connection_grants'])assert.equal((await store.query(`SELECT * FROM ${table} WHERE bot_id=$1`,['scout'])).length,0,table);
 assert.equal(await store.receipt(parent.id,'tool'),null);
 await store.saveDesktop(s);await store.event('scout','system','Late worker event');
 assert.equal((await store.desktops()).length,0);assert.equal((await store.events('scout')).length,0);
 const tombstone=await store.task(parent.id);assert.equal(tombstone.status,'cancelled');assert(!JSON.stringify(tombstone).includes('PRIVATE'));
 await assert.rejects(store.saveTask(active),/deleted/);
 assert.equal((await store.artifact(artifact.id,true)).content.toString(),'Immutable shared file');
 assert.equal((await connections.grants('shared')).length,1);assert.equal((await connections.connection('shared')).id,'shared');
 assert((await store.chats('maker')).some(chat=>chat.content==='Shared handoff'));
 // Finishing a handoff must still work when its parent bot has been deleted.
 await store.saveTask({...child,status:'running'});await store.finishTask(child.id,'completed','Child completed');
 assert.equal((await store.task(child.id)).status,'completed');
 assert((await store.query('SELECT json FROM routines WHERE id=$1',[routine.id]))[0].json.deletedAt);
 await assert.rejects(lab.submit('scout','revive'),/not found/);
 await lab.deleteBot('scout'); // explicit repeated requests are idempotent
});
test('failed and unknown cleanup remains visible and blocks execution until explicit retry',async()=>{
 let fail=true;const {store,lab}=await setup({terminate:async()=>{if(fail)throw new Error('uncertain')}});
 const s=await lab.start('scout');s.sandboxId='sbx-failure';s.status='ready';await store.saveDesktop(s);
 await assert.rejects(lab.deleteBot('scout'),/cleanup is not confirmed/);
 assert((await lab.state()).bots.find(bot=>bot.id==='scout').deletingAt);
 assert.equal(s.status,'cleanup-needed');assert.equal((await store.desktops())[0].sandboxId,'sbx-failure');
 await assert.rejects(lab.submit('scout','new work'),/being deleted/);await assert.rejects(lab.start('scout'),/being deleted/);
 fail=false;await lab.deleteBot('scout');assert.equal((await store.desktops()).length,0);
 const unknown=await lab.start('maker');await lab.claim(unknown,{kind:'desktop',executionId:'worker'});
 await assert.rejects(lab.deleteBot('maker'),/cleanup is not confirmed/);
 assert.equal((await store.desktops())[0].workspaceClaimed,true);
 // A late worker reports the ID once. Cleanup can now be explicitly resumed.
 unknown.sandboxId='sbx-late';unknown.status='cleanup-needed';await store.saveDesktop(unknown);
 await lab.deleteBot('maker');assert.equal((await store.desktops()).length,0);
});
test('deletion fences a delayed dispatch and cannot recreate its desktop record',async()=>{
 const started=Promise.withResolvers(),release=Promise.withResolvers();
 const {store,lab}=await setup({dispatch:async()=>{started.resolve();await release.promise;return 'late-dispatch'}});
 const starting=lab.start('scout');await started.promise;
 const deleting=lab.deleteBot('scout');
 // Wait for the deletion's durable admission fence, without timing sleeps.
 while(!(await store.bot('scout',{includeDeleting:true})).deletingAt)await new Promise(resolve=>setImmediate(resolve));
 release.resolve();const s=await starting;await deleting;
 assert.equal(s.stopped,true);assert.equal((await store.desktops()).length,0);
 await assert.rejects(lab.claim(s,{kind:'desktop',executionId:'late-worker'}),/ended/);
});
test('tenant deletion preserves foreign keys, committed budget and the other workspace',async t=>{
 const f=await testTenancy(t,{issuer:'https://id.example',subjects:['a','b']}),bot=(await f.A.bots())[0],other=(await f.B.bots())[0];
 const lab=await Lab.open(f.A,{publicUrl:'https://example.test',seconds:600,agentConfigured:true,tenantScope:f.a},{dispatch:async()=> 'test',terminate:async()=>{},assertMembership:()=>f.store.assertMembership(f.a)});
 await assert.rejects(lab.deleteBot(other.id),/not found/);
 const parent=await f.A.createTask(bot.id,'private',{authorization:f.a});
 await f.A.createTask((await f.A.bots())[1].id,'handoff',{parentId:parent.id,authorization:f.a});
 const file=await f.A.saveArtifact({name:'shared.txt',content:'keep',botId:bot.id,taskId:parent.id});
 await f.B.updateBotSidebar(other.id,{pinned:true});
 const routine=(await lab.routines.operate(bot.id,'create',{name:'Budget',prompt:'private',expression:'0 9 * * *',timeZone:'Europe/Paris',enabled:false},{requestId:'budget-routine'})).routine;
 const occurrence={id:'budget-occurrence',routineId:routine.id,scheduleVersion:1,kind:'scheduled',scheduledAt:new Date().toISOString(),localTime:'test',taskId:parent.id,budgetReservation:{day:'2026-11-10',amountMicros:900}};
 await lab.routines.saveOccurrence(occurrence);
 await lab.deleteBot(bot.id);
 assert.equal((await f.B.bot(other.id)).sidebar.pinned,true);assert.equal((await f.A.artifact(file.id,true)).content.toString(),'keep');
 const [{json:retained}]=await f.A.query('SELECT json FROM routine_occurrences WHERE id=$1',[occurrence.id]);assert.equal(retained.budgetReservation.amountMicros,900);
 assert.equal((await f.A.bots()).length,BOT_DEFAULTS.length-1);assert.equal((await f.B.bots()).length,BOT_DEFAULTS.length);
});

test('sidebar HTTP requires sign-in and same origin; deletion is idempotent and never starts compute',async t=>{
 const store=await testStore(),config={port:0,password:'sidebar-http-test-password',bridgeSecret:'x'.repeat(40),agentConfigured:false,executionEnabled:false};
 const app=await createApp(config,{dispatch:async()=>{throw new Error('must not dispatch')},terminate:async()=>{}},store);
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');config.port=app.server.address().port;
 t.after(async()=>{await app.close();await store.close()});const base=`http://127.0.0.1:${config.port}`;let cookie='';
 const post=(path,body={},origin=base)=>fetch(base+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie},body:JSON.stringify(body)});
 assert.equal((await post('/api/bots/scout/delete')).status,401);
 const login=await post('/login',{password:config.password});cookie=login.headers.get('set-cookie').split(';')[0];
 assert.equal((await post('/api/bots/scout/delete',{},'https://foreign.example')).status,403);
 assert.equal((await post('/api/bots/scout/sidebar',{pinned:true,name:'Named'})).status,200);
 assert.equal((await store.bot('scout')).sidebar.pinned,true);
 assert.equal((await post('/api/bots/scout/delete')).status,200);
 assert.equal((await post('/api/bots/scout/delete')).status,200);
 assert.equal((await post('/api/bots/scout/sidebar',{hidden:false})).status,400);
 assert.equal((await store.bots()).length,BOT_DEFAULTS.length-1);
});
