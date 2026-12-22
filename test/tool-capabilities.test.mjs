import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {testStore} from './database.mjs';
import {testTenancy} from './tenancy-database.mjs';
import {Lab} from '../src/lab.ts';
import {createApp} from '../src/server.ts';
import {availableTools,runAgent} from '../src/agent.ts';
import {executeBotTask} from '../src/task-worker.ts';
import {CORE_TOOL_IDS,LEGACY_CORE_TOOLS,effectiveToolPolicy} from '../shared/contracts/tool-capability.ts';

const config={agentConfigured:true,seconds:600,publicUrl:'https://example.test'};
async function setup(t,enabledTools=[]){
 const store=await testStore(),bot=await store.createBot({name:'Any bot',enabledTools},'bot');const dispatched=[],terminated=[];
 const lab=await Lab.open(store,config,{dispatch:async(...args)=>{dispatched.push(args);return 'run'},terminate:async id=>terminated.push(id)});t.after(()=>lab.close());
 const task=await lab.submit(bot.id,'Do what I asked');await lab.pump(bot.id);const queued=await store.task(task.id),identity={attemptId:queued.attemptId,executionId:'worker'};await lab.claimRun(task.id,identity);
 const call=(name,args={},callId=name)=>({...identity,name,args,callId,epoch:0});
 const update=async tools=>lab.updateBotProfile(bot.id,{name:bot.name,instructions:'',enabledTools:tools,expectedToolPolicyRevision:(await store.bot(bot.id)).toolPolicyRevision});
 return {store,bot,task,lab,identity,call,update,dispatched,terminated};
}

test('new bot defaults empty; legacy migration preserves only frozen old grants; cosmetic edits do not grant tools',async()=>{
 const store=await testStore();assert.deepEqual((await store.bot('scout')).enabledTools,[...LEGACY_CORE_TOOLS]);
 const bot=await store.createBot({name:'New'},'new');assert.deepEqual(bot.enabledTools,[]);
 assert.deepEqual((await store.updateBotProfile(bot.id,{name:'Renamed',instructions:'Use every tool'})).enabledTools,[]);
 await assert.rejects(store.updateBotProfile(bot.id,{name:'New',enabledTools:['computer']}),/settings changed/);
 const enabled=await store.updateBotProfile(bot.id,{name:'New',enabledTools:['computer'],expectedToolPolicyRevision:1});assert.equal(enabled.toolPolicyRevision,2);
 await assert.rejects(store.updateBotProfile(bot.id,{name:'Stale',enabledTools:[],expectedToolPolicyRevision:1}),/settings changed/);
 await assert.rejects(store.updateBotProfile(bot.id,{name:'Forged',enabledTools:['admin'],expectedToolPolicyRevision:2}),/available tools/);
 const legacy=await store.bot('scout');delete legacy.toolPolicyVersion;delete legacy.toolPolicyRevision;delete legacy.enabledTools;await store.saveBot(legacy);
 await store.migrateToolPolicies();assert.deepEqual((await store.bot('scout')).enabledTools,[...LEGACY_CORE_TOOLS]);await store.migrateToolPolicies();assert.equal((await store.bot('scout')).toolPolicyRevision,1);
});

test('task tool snapshot cannot expand with later settings or be overwritten',async t=>{
 const f=await setup(t,[]);await f.update(['computer','handoff']);const current=await f.store.bot(f.bot.id),task=await f.store.task(f.task.id);
 assert.deepEqual(effectiveToolPolicy(task,current),[]);assert.deepEqual((await f.lab.taskContext(task.id,f.identity)).enabledTools,[]);
 await assert.rejects(f.lab.requestComputer(task.id,{...f.identity,callId:'pc',reason:'Browse'}),/not enabled/);
 await assert.rejects(f.store.saveTask({...task,toolPolicy:{...task.toolPolicy,enabledTools:['computer']}}),/immutable/);
 await f.lab.finishRun(task.id,{...f.identity,text:'Done'});const next=await f.lab.submit(f.bot.id,'Next task');assert.deepEqual(next.toolPolicy.enabledTools,['computer','handoff']);
});

test('direct API methods deny disabled tools and unreserved skill workspaces before compute',async t=>{
 const f=await setup(t,[]);
 await assert.rejects(f.lab.skillStart(f.task.id,f.call('install_skill',{source:'render-oss/skills'})),/not enabled/);
 await assert.rejects(f.lab.skillStart(f.task.id,f.call('run_skill',{skill:'render-web-services',command:'echo hi'})),/not enabled/);
 await assert.rejects(f.lab.taskTool(f.task.id,f.call('handoff',{botId:'maker',prompt:'Help'})),/not enabled/);
 await assert.rejects(f.lab.requestWorkspace(f.task.id,{...f.identity,callId:'forged',reason:'Execute'}),/authorized skill/);
 await assert.rejects(f.lab.taskAction(f.task.id,{...f.identity,epoch:0,action:{action:'screenshot'}}),/not enabled/);
 assert.equal(f.dispatched.length,1);assert.equal(f.lab.sessions.size,0);
 for(const name of ['create_routine','list_routines','save_note','list_notes','save_artifact','read_skill'])assert.ok(availableTools(await f.lab.taskContext(f.task.id,f.identity)).some(t=>t.name===name));
});

test('agent rejects forged special tool calls before start-computer/skill callbacks',async()=>{
 const state={mode:'agent',stopped:false,epoch:0,prompt:'Hello',enabledTools:[]};let calls=0,turn=0;
 await runAgent({getState:async()=>state,event:async()=>{},tool:async()=>{calls++},action:async()=>{calls++},startComputer:async()=>{calls++},skillOperation:async()=>{calls++},modelRequest:async()=>turn++===0?{stop_reason:'tool_use',content:[{type:'tool_use',id:'c',name:'start_computer',input:{reason:'Forged'}},{type:'tool_use',id:'i',name:'install_skill',input:{source:'render-oss/skills'}}]}:{stop_reason:'end_turn',content:[{type:'text',text:'Tool unavailable.'}]}});
 assert.equal(calls,0);assert.equal(availableTools({}).some(t=>t.name==='computer'||t.name==='start_computer'),false);
});

test('revocation fences model context, queued work and late tool calls while accounting still records usage',async t=>{
 const f=await setup(t,['computer','handoff']);const queued=await f.lab.submit(f.bot.id,'Later work');
 await f.update([]);assert.equal((await f.store.task(f.task.id)).status,'interrupted');assert.equal((await f.store.task(queued.id)).status,'cancelled');
 await assert.rejects(f.lab.taskContext(f.task.id,f.identity),/no longer owns/);
 await assert.rejects(f.lab.taskTool(f.task.id,f.call('save_artifact',{name:'late.txt',content:'Late'})),/no longer owns/);
 const usage={provider:'openai',model:'test',known:true,inputTokens:5,outputTokens:2,totalTokens:7};
 await f.lab.taskEvent(f.task.id,{...f.identity,kind:'usage',metadata:{turn:0,usage}});
 assert.equal((await f.store.task(f.task.id)).modelUsage[`${f.identity.attemptId}:0`].totalTokens,7);
 assert.deepEqual(await f.lab.finishRun(f.task.id,{...f.identity,text:'Late success'}),{ignored:true});
 await f.update(['computer','handoff']);await assert.rejects(f.lab.taskContext(f.task.id,f.identity),/no longer owns/);
});

test('revoking in-flight skills terminates their sandbox and rejects late outputs without losing cleanup fence',async t=>{
 const f=await setup(t,['skills_install']);const input=f.call('install_skill',{source:'render-oss/skills'},'install');
 await f.lab.skillStart(f.task.id,input);await f.lab.requestWorkspace(f.task.id,{...f.identity,callId:'install',reason:'Requested install'});
 const s=f.lab.desktop(f.bot.id);s.sandboxId='sbx-test';s.workspaceReady=true;await f.lab.skillInput(f.task.id,input);
 await f.update([]);assert.deepEqual(f.terminated,['sbx-test']);assert.equal(s.stopped,true);
 const result=await f.lab.skillFinish(f.task.id,{...f.identity,callId:'install',skills:[]});assert.deepEqual(result,{ignored:true});
 assert.equal((await f.store.skillOperation(f.task.id,'install')).status,'interrupted');assert.equal((await f.store.skills(f.bot.id)).some(s=>!s.bundled),false);
});

test('reserved workspace permissions are rechecked at worker claim; human watch/control remains separate',async t=>{
 const f=await setup(t,['computer']);await f.lab.requestComputer(f.task.id,{...f.identity,callId:'computer',reason:'Requested browse'});
 const s=f.lab.desktop(f.bot.id);await f.update([]);await assert.rejects(f.lab.claim(s,{kind:'desktop',executionId:'desktop'}),/stale|ended|no longer/);
 const human=await f.lab.start(f.bot.id);assert.equal(human.createdForTaskId,undefined);await f.lab.claim(human,{kind:'desktop',executionId:'human-desktop'});
 const context=await f.lab.context(human);assert.equal(context.stopped,false);
});

test('new bot chat and file results still execute without optional capabilities or any sandbox',async t=>{
 const store=await testStore(),bot=await store.createBot({name:'Chat'},'chat');const lab=await Lab.open(store,config,{dispatch:async()=> 'run',terminate:async()=>{}});t.after(()=>lab.close());
 const task=await lab.submit(bot.id,'Save hello.txt');await lab.pump(bot.id);const pending=await store.task(task.id);let turn=0;
 const methods={claim:'claimRun',context:'taskContext',event:'taskEvent',tool:'taskTool',finish:'finishRun'};
 await executeBotTask({taskId:task.id,attemptId:pending.attemptId,request:(op,input)=>lab[methods[op]](task.id,input),modelRequest:async(_,state)=>{
  assert.deepEqual(state.enabledTools,[]);return turn++===0?{stop_reason:'tool_use',content:[{type:'tool_use',id:'save',name:'save_artifact',input:{name:'hello.txt',content:'Hello'}}]}:{stop_reason:'end_turn',content:[{type:'text',text:'Saved.'}]};
 }});
 assert.equal(lab.sessions.size,0);assert.equal((await store.artifacts()).length,1);
});

test('capability HTTP settings enforce current revision and tenant isolation rejects foreign profile changes',async t=>{
 const store=await testStore(),local={...config,port:0,password:'fixture',bridgeSecret:'b'.repeat(40)};const app=await createApp(local,{dispatch:async()=> 'run',terminate:async()=>{}},store);t.after(()=>app.close());app.server.listen(0,'127.0.0.1');await once(app.server,'listening');local.port=app.server.address().port;
 const base=`http://127.0.0.1:${local.port}`,post=(path,input,cookie)=>fetch(base+path,{method:'POST',headers:{Origin:base,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(input)});
 assert.equal((await fetch(base+'/api/tool-catalog')).status,401);const login=await post('/login',{password:'fixture'}),cookie=login.headers.get('set-cookie').split(';')[0];
 assert.equal((await post('/api/bots/scout/settings',{name:'Scout',enabledTools:[]},cookie)).status,409);
 assert.equal((await post('/api/bots/scout/settings',{name:'Scout',enabledTools:[],expectedToolPolicyRevision:1},cookie)).status,200);
 assert.equal((await post('/api/bots/scout/settings',{name:'Scout',enabledTools:['computer'],expectedToolPolicyRevision:1},cookie)).status,409);
 const db=await testTenancy(t),[a]=await db.A.bots();await assert.rejects(db.B.updateBotProfile(a.id,{name:'Foreign',enabledTools:[],expectedToolPolicyRevision:1}),/not found/);
});
