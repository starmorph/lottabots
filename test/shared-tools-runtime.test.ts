import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {testStore} from './helpers/model-database.ts';
import {fixtureCatalog} from './helpers/model-catalog.ts';
import {Lab} from '../src/lab.ts';
import type {RuntimeDeps} from '../src/runtime-types.ts';
import {qualifiedSelection} from '../src/providers/catalog.ts';
const selection={provider:'gemini',model:'gemini-3.8-flash'} as const;
async function fixture(t:TestContext,deps:Partial<RuntimeDeps>={}){
  const store=await testStore(t);store.defaultModel=selection;store.modelCatalog=fixtureCatalog(selection);
  const bot=await store.createBot({name:'Shared test',enabledTools:['web_search','coding','skills_run'],modelSelection:selection},'shared-fixture');
  const lab=await Lab.open(store,{agentConfigured:true,seconds:600,port:0,publicUrl:'https://example.test',bridgeSecret:'fixture-secret'.repeat(3)},{dispatch:async()=> 'run',terminate:async()=>{},...deps});t.after(()=>lab.close());
  const submitted=await lab.submit(bot.id,'Research');await lab.pump(bot.id);const task=await store.task(submitted.id);assert.ok(task.attemptId);const identity={attemptId:task.attemptId,executionId:'shared-worker'};
  return {store,lab,task,identity,bot};
}
test('shared profile rejects old workers before claim and stays immutable when catalogue changes',async t=>{
  const {store,lab,task,identity,bot}=await fixture(t);
  await assert.rejects(lab.claimRun(task.id,identity),/does not support/);
  assert.equal((await store.task(task.id)).executionId,null);
  const before=task.modelConfiguration;
  store.modelCatalog={mode:'shared-v1',models:[]};
  await lab.claimRun(task.id,{...identity,executionProfileVersion:1});
  assert.deepEqual((await store.task(task.id)).modelConfiguration,before);
  await assert.rejects(store.createTask(bot.id,'New unqualified task'),/not qualified/);
  await store.updateBotProfile(bot.id,{name:'Rename still allowed',modelSelection:selection});
  assert.equal((await store.bot(bot.id)).name,'Rename still allowed');
  assert.equal((await store.createBot({name:'Shared test',enabledTools:['web_search','coding','skills_run'],modelSelection:selection},'shared-fixture')).id,bot.id);
});
test('shared search is fenced, deduplicated and does not create compute',async t=>{
  let requests=0;
  const {store,lab,task,identity}=await fixture(t,{webSearch:{env:{BRAVE_SEARCH_API_KEY:'fixture'},fetch:async()=>{requests++;return Response.json({web:{results:[{title:'Result',description:'Public',url:'https://example.org'}]}});}}});
  await lab.claimRun(task.id,{...identity,executionProfileVersion:1});
  const call={...identity,name:'web_search',args:{query:'public information'},callId:'search_1',epoch:0};
  const [a,b]=await Promise.all([lab.taskTool(task.id,call),lab.taskTool(task.id,call)]);assert.deepEqual(a,b);assert.equal(requests,1);
  assert.deepEqual(await lab.taskTool(task.id,call),a);assert.equal(requests,1);assert.equal(lab.sessions.size,0);
  assert.ok(await store.receipt(task.id,'async:search_1'));
  await assert.rejects(lab.taskTool(task.id,{...call,args:{query:'changed'}}),/input changed/);
  await assert.rejects(lab.taskTool(task.id,{...call,executionId:'stale'}),/no longer owns/);
});
test('revoking search discards in-flight results without holding the transaction lock',async t=>{
  let start!:()=>void,release!:()=>void;
  const began=new Promise<void>(resolve=>{start=resolve;}),waiting=new Promise<void>(resolve=>{release=resolve;});
  const {store,lab,task,identity,bot}=await fixture(t,{webSearch:{env:{BRAVE_SEARCH_API_KEY:'fixture'},fetch:async()=>{start();await waiting;return Response.json({web:{results:[]}});}}});
  await lab.claimRun(task.id,{...identity,executionProfileVersion:1});
  const rejected=assert.rejects(lab.taskTool(task.id,{...identity,name:'web_search',args:{query:'public'},callId:'pending',epoch:0}),/no longer owns|not enabled/);
  await began;await lab.updateBotProfile(bot.id,{name:bot.name,enabledTools:[],expectedToolPolicyRevision:1});release();await rejected;
  assert.equal(await store.receipt(task.id,'async:pending'),null);
});
test('nested coding usage is bound to its operation, deduplicated independently, and fenced against stale workers',async t=>{
  const {store,lab,task,identity}=await fixture(t);
  await lab.claimRun(task.id,{...identity,executionProfileVersion:1});
  await store.saveSkillOperation({taskId:task.id,callId:'coding_1',hash:'fixture',name:'coding_agent',args:{agent:'builtin',prompt:'work'},status:'running',...identity});
  const usage={...selection,known:true,inputTokens:10,outputTokens:5,totalTokens:15};
  const input={...identity,kind:'usage',metadata:{turn:0,codingCallId:'coding_1',usage}};
  await lab.taskEvent(task.id,input);await lab.taskEvent(task.id,input);
  await lab.taskEvent(task.id,{...identity,kind:'usage',metadata:{turn:0,usage}});
  assert.equal(Object.keys((await store.task(task.id)).modelUsage??{}).length,2);
  await assert.rejects(lab.taskEvent(task.id,{...input,metadata:{...input.metadata,usage:{...usage,totalTokens:16}}}),/receipt changed/);
  await assert.rejects(lab.taskEvent(task.id,{...input,metadata:{...input.metadata,codingCallId:'not-owned'}}),/stale/);
  await assert.rejects(lab.taskEvent(task.id,{...input,executionId:'stale'}),/stale/);
  assert.deepEqual((await store.task(task.id)).modelConfiguration,qualifiedSelection(selection,store.modelCatalog));
});
