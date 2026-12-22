import test from 'node:test';
import assert from 'node:assert/strict';
import {testStore} from './database.mjs';
import {testTenancy} from './tenancy-database.mjs';
import {Lab} from '../src/lab.ts';
import {executeBotTask} from '../src/task-worker.ts';
import {RECOVERY_PREFIX,recoveryHash} from '../src/recovery/service.ts';

const methods={claim:'claimRun',context:'taskContext',event:'taskEvent','usage-v2':'taskEvent',tool:'taskTool',finish:'finishRun',recovery:'taskRecovery'};
const modelConfiguration={provider:'openai',model:'test-model',protocolVersion:1};
const answer=text=>({content:[{type:'text',text}],stop_reason:'end_turn'});
const save=()=>({content:[{type:'text',text:'Saving a file.'},{type:'tool_use',id:'save-1',name:'save_artifact',input:{name:'result.md',content:'confirmed contents'}}],stop_reason:'tool_use'});
async function setup(t){
  const store=await testStore(),dispatches=[];
  store.defaultModel={provider:modelConfiguration.provider,model:modelConfiguration.model};
  const lab=await Lab.open(store,{agentConfigured:true,publicUrl:'https://example.test',seconds:600},{dispatch:async(...args)=>{dispatches.push(args);return 'workflow';},terminate:async()=>{}});
  t.after(async()=>{await lab.close();await store.close();});
  const created=await lab.submit('scout','Make a file');await lab.pump('scout');
  const run=async(modelRequest,{stepTurn,intercept,configuration=modelConfiguration}={})=>{
    const task=await store.task(created.id);
    return executeBotTask({taskId:task.id,attemptId:task.attemptId,durable:true,modelConfiguration:configuration,stepTurn,modelRequest,request:async(op,input)=>{
      const next=()=>op==='recovery-v2'?lab.taskRecovery(task.id,input,{deliveryVersion:2}):lab[methods[op]](task.id,input);
      return intercept?intercept(op,input,next):next();
    }});
  };
  const resume=async()=>{const task=await store.task(created.id);await lab.resumeTask(task.id,{revision:task.recovery.revision});await lab.pump(task.botId);};
  return {store,lab,run,resume,taskId:created.id,dispatches};
}

test('flow turns persist model/tool results and replay a committed step without repeating effects',async t=>{
  const {run,store,taskId}=await setup(t);let models=0;
  assert.deepEqual(await run(async()=>{models++;return save();},{stepTurn:0}),{done:false});
  const before=await store.task(taskId);assert.equal(before.recovery.turn,1);
  assert.deepEqual(await run(async()=>{throw new Error('must not call model');},{stepTurn:0}),{done:false});
  assert.deepEqual(await run(async messages=>{models++;assert.equal(messages.at(-1).content[0].tool_use_id,'save-1');return answer('Done');},{stepTurn:1}),{done:true,text:'Done'});
  assert.equal(models,2);assert.equal((await store.artifacts()).length,1);
  assert.deepEqual(await run(async()=>{throw new Error('already finished');},{stepTurn:1}),{done:true,text:'Done'});
});

test('lost model-result acknowledgement resumes the saved response, including private provider replay data',async t=>{
  const {run,store,lab,resume,taskId}=await setup(t);let models=0;
  await assert.rejects(run(async()=>{models++;return {...answer('Confirmed answer'),modelMessages:[{role:'assistant',content:'Confirmed answer',opaque:'PRIVATE_PROVIDER_REPLAY'}]};},{intercept:async(op,input,next)=>{
    const result=await next();if(['recovery','recovery-v2'].includes(op)&&input.phase==='complete'&&input.key==='model:0')throw new Error('lost ack');return result;
  }}),/could not be confirmed/);
  const failed=await store.task(taskId);assert.equal(failed.recovery.pending,null);
  assert.equal(JSON.stringify(await lab.state()).includes('PRIVATE_PROVIDER_REPLAY'),false);
  await resume();assert.deepEqual(await run(async()=>{models++;throw new Error('model must not repeat');}),{text:'Confirmed answer'});
  assert.equal(models,1);assert.equal((await store.chats('scout')).filter(c=>c.kind==='assistant'&&c.content==='Confirmed answer').length,1);
});

test('lost tool-result acknowledgement resumes without duplicate artifacts or commentary',async t=>{
  const {run,store,resume}=await setup(t);let models=0;
  await assert.rejects(run(async()=>{models++;return save();},{intercept:async(op,input,next)=>{
    const result=await next();if(['recovery','recovery-v2'].includes(op)&&input.phase==='complete'&&input.key==='tool:0:0')throw new Error('lost ack');return result;
  }}),/could not be confirmed/);
  await resume();await run(async()=>{models++;return answer('Finished');});
  assert.equal(models,2);assert.equal((await store.artifacts()).length,1);
  assert.equal((await store.chats('scout')).filter(c=>c.kind==='assistant'&&c.content==='Saving a file.').length,1);
});

test('uncertain model streams are blocked rather than billed or replayed again',async t=>{
  const {run,store,lab,taskId}=await setup(t);let models=0;
  await assert.rejects(run(async(_m,_s,{onTextDelta})=>{models++;await onTextDelta('Partial');throw new Error('provider disconnected');}),/could not be confirmed/);
  const task=await store.task(taskId);assert.equal(task.recovery.status,'blocked');assert.equal(task.recovery.pending,'model:0');
  await assert.rejects(lab.resumeTask(taskId,{revision:task.recovery.revision}),/uncertain/);assert.equal(models,1);
  assert.equal((await store.chats('scout')).filter(c=>c.content==='Partial').length,1);
});

test('an effect completed before its receipt remains uncertain and is never replayed',async t=>{
  const {run,store,lab,taskId}=await setup(t);
  await assert.rejects(run(async()=>save(),{intercept:async(op,input,next)=>{
    const result=await next();if(op==='tool')throw new Error('effect ran, transport lost');return result;
  }}),/could not be confirmed/);
  assert.equal((await store.artifacts()).length,1);
  const task=await store.task(taskId);assert.equal(task.recovery.pending,'tool:0:0');
  await assert.rejects(lab.resumeTask(taskId,{revision:task.recovery.revision}),/uncertain/);
});

test('explicit recovery after restart reuses committed turns and fences previous workers',async t=>{
  const {run,store,lab,resume,taskId}=await setup(t);
  await run(async()=>save(),{stepTurn:0});const old=await store.task(taskId);
  await store.recover();assert.equal((await store.bot('scout')).paused,true);
  await resume();
  await assert.rejects(lab.taskRecovery(taskId,{attemptId:old.attemptId,executionId:old.executionId,phase:'load'}),/no longer/);
  assert.deepEqual(await run(async()=>{throw new Error('old turn');},{stepTurn:0}),{done:false});
  await run(async()=>answer('Recovered'),{stepTurn:1});assert.equal((await store.artifacts()).length,1);
});

test('changed input, out-of-order completion and takeover while an operation is pending fail closed',async t=>{
  const {store,lab,taskId}=await setup(t),task=await store.task(taskId),identity={attemptId:task.attemptId,executionId:'first',modelConfiguration};
  await lab.claimRun(taskId,identity);await lab.taskRecovery(taskId,{...identity,phase:'load'});
  await lab.taskRecovery(taskId,{...identity,phase:'begin',key:'model:0',input:{a:1,b:2}});
  await assert.rejects(lab.taskRecovery(taskId,{...identity,phase:'begin',key:'model:0',input:{a:2}}),/input changed/);
  await assert.rejects(lab.taskRecovery(taskId,{...identity,phase:'complete',key:'model:1',result:answer('wrong')}),/stale/);
  assert.deepEqual(await lab.claimRun(taskId,{attemptId:task.attemptId,executionId:'replacement',recoveryTurn:0,modelConfiguration}),{settled:{done:true,blocked:true}});
  await assert.rejects(lab.taskRecovery(taskId,{...identity,phase:'complete',key:'model:0',result:answer('late')}),/no longer/);
  assert.equal(recoveryHash({a:1,b:2}),recoveryHash({b:2,a:1}));
});

test('restore quarantine blocks both worker claims and explicit resume',async t=>{
  const {run,store,lab,taskId}=await setup(t);await run(async()=>save(),{stepTurn:0});
  await store.recover();const task=await store.task(taskId);
  await store.saveTask({...task,restoreQuarantined:true,recovery:{...task.recovery,status:'quarantined'}});
  await assert.rejects(lab.resumeTask(taskId,{revision:task.recovery.revision}),/quarantined/);
  await assert.rejects(lab.claimRun(taskId,{attemptId:task.attemptId,executionId:'restore-worker',recoveryTurn:1}),/quarantined/);
  assert.equal((await lab.state()).bots.find(b=>b.id==='scout').tasks[0].recovery.canResume,false);
});

test('execution deadline survives flow retries; explicit resume starts a new bounded attempt',async t=>{
  const {run,store,lab,resume,taskId}=await setup(t);
  await run(async()=>save(),{stepTurn:0});const task=await store.task(taskId);
  assert.equal(task.executionDeadlineAt-task.startedAt,1_200_000);
  await store.saveTask({...task,executionDeadlineAt:Date.now()-1});
  await assert.rejects(lab.taskContext(taskId,{attemptId:task.attemptId,executionId:task.executionId}),/time limit/);
  assert.deepEqual(await run(async()=>{throw new Error('expired model call');},{stepTurn:1}),{done:true,blocked:true});
  assert.equal((await store.task(taskId)).executionDeadlineAt< Date.now(),true);
  const publicTask=(await lab.state()).bots.find(b=>b.id==='scout').tasks[0];
  assert.equal(publicTask.recovery.canResume,true);assert.equal('modelConfig' in publicTask.recovery,false);
  await resume();const renewed=await store.task(taskId);
  assert.notEqual(renewed.attemptId,task.attemptId);assert.ok(renewed.executionDeadlineAt>Date.now());
  await run(async()=>answer('Continued'),{stepTurn:1});
});

test('resume eligibility reflects current permissions and pending work, not only checkpoint existence',async t=>{
  const {run,store,lab,taskId}=await setup(t);await run(async()=>save(),{stepTurn:0});await store.recover();
  const view=async()=>(await lab.state()).bots.find(b=>b.id==='scout').tasks.find(t=>t.id===taskId).recovery;
  assert.equal((await view()).canResume,true);
  await store.saveBot({...await store.bot('scout'),enabledTools:[],toolPolicyRevision:2});
  assert.equal((await view()).canResume,false);assert.match((await view()).reason,/access changed/);
});

test('worker provider/model fingerprint prevents replay across configuration changes',async t=>{
  const {run,store,lab,resume,taskId}=await setup(t);await run(async()=>save(),{stepTurn:0});await store.recover();await resume();
  const result=await run(async()=>{throw new Error('changed model must not run');},{stepTurn:0,configuration:{provider:'anthropic',model:'different-model',protocolVersion:1}});
  assert.deepEqual(result,{done:true,blocked:true});
  const task=await store.task(taskId);assert.equal(task.recovery.status,'configuration-changed');assert.equal(task.status,'interrupted');
  const publicTask=(await lab.state()).bots.find(b=>b.id==='scout').tasks[0];assert.equal(publicTask.recovery.canResume,false);
  assert.equal((await store.artifacts()).length,1);
});

test('durable execution rejects a missing model identity before claiming work',async t=>{
  const {run,store,taskId}=await setup(t);
  await assert.rejects(run(async()=>answer('Never'),{configuration:null}),/explicit provider/);
  assert.equal((await store.task(taskId)).status,'dispatching');
});

test('sandbox tasks and changed bot instructions cannot be resumed from chat checkpoints',async t=>{
  const {run,store,lab,taskId}=await setup(t);await run(async()=>save(),{stepTurn:0});await store.recover();
  let task=await store.task(taskId);await store.saveTask({...task,workspaceRequest:{callId:'old-sandbox'}});
  await assert.rejects(lab.resumeTask(taskId,{revision:task.recovery.revision}),/sandbox/);
  await store.saveTask(task);await store.saveBot({...await store.bot('scout'),instructions:'New instructions'});
  await assert.rejects(lab.resumeTask(taskId,{revision:task.recovery.revision}),/instructions changed/);
});

test('recovery receipts inherit actual tenant RLS and cannot reference another workspace task',async t=>{
  const {A,B,a,b}=await testTenancy(t),botA=(await A.bots())[0],botB=(await B.bots())[0];
  const task=await B.createTask(botB.id,'Private',{authorization:b});
  await B.putRecoveryReceipt(task.id,RECOVERY_PREFIX+'model:0',{result:'PRIVATE_RECOVERY_B'});
  assert.equal(await A.receipt(task.id,RECOVERY_PREFIX+'model:0'),null);
  await assert.rejects(A.putRecoveryReceipt(task.id,RECOVERY_PREFIX+'model:0',{result:'overwrite'}),/not found/);
  const own=await A.createTask(botA.id,'Own',{authorization:a});
  await A.putRecoveryReceipt(own.id,RECOVERY_PREFIX+'model:0',{result:'PRIVATE_RECOVERY_A'});
  assert.equal((await B.receipt(task.id,RECOVERY_PREFIX+'model:0')).result,'PRIVATE_RECOVERY_B');
});
