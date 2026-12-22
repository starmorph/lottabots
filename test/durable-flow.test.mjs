import test from 'node:test';
import assert from 'node:assert/strict';
import {runDurableBotFlow,durableDispatchEnabled} from '../src/durable-flow.ts';
test('hosted flow replays confirmed turns in order and stops on blocked outcomes',async()=>{
 const history=[],input={taskId:'task',attemptId:'attempt',scope:{workspaceId:'private'}};let effects=0;
 function context(){let index=0;return {step:async(name,fn,args,options)=>{
   const position=index++;assert.equal(name,'bot-turn-v1');assert.equal(options.retry.maxRetries,1);
   if(history[position]){assert.deepEqual(args,history[position].args);return history[position].result;}
   const result=await fn(...args);history[position]={args,result};return result;
 }};}
 const run=async(_task,_attempt,_scope,turn)=>{effects++;return {done:turn===2,blocked:turn===2};};
 assert.deepEqual(await runDurableBotFlow(context(),input,run),{done:true,blocked:true});assert.equal(effects,3);
 assert.deepEqual(await runDurableBotFlow(context(),input,async()=>{throw new Error('Never repeat recorded work');}),{done:true,blocked:true});assert.equal(effects,3);
});
test('local execution never dispatches an unsupported flow and hosted flow dispatch is explicit',()=>{
 assert.equal(durableDispatchEnabled({}),false);
 assert.equal(durableDispatchEnabled({DURABLE_EXECUTION_ENABLED:'true',RENDER_USE_LOCAL_DEV:'true'}),false);
 assert.equal(durableDispatchEnabled({DURABLE_EXECUTION_ENABLED:'true',RENDER_USE_LOCAL_DEV:'false'}),true);
});
