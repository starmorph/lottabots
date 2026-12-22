import test from 'node:test';
import assert from 'node:assert/strict';
import {debugTrace} from '../shared/contracts/debug-trace.ts';
import {normalizeBotProfile} from '../shared/contracts/bot-profile.ts';
import {testStore} from './database.mjs';
import {runAgent} from '../src/agent.ts';

test('debug traces accept only bounded structural fields',()=>{
 const trace=debugTrace({phase:'model',state:'failed',operation:'model:2',httpStatus:400,requestId:'req_test',code:'model_rejected',durationMs:12,error:'SECRET',headers:{authorization:'SECRET'},prompt:'SECRET',screenshot:'SECRET',inputItems:Infinity});
 assert.deepEqual(trace,{phase:'model',state:'failed',code:'model_rejected',operation:'model:2',durationMs:12,httpStatus:400,requestId:'req_test'});
 assert.throws(()=>debugTrace({phase:'SECRET',state:'failed'}));
 assert.equal(debugTrace({phase:'tool',state:'failed',code:'SECRET',requestId:'Bearer SECRET'}).code,undefined);
 assert.throws(()=>normalizeBotProfile({name:'Scout',debugEnabled:'true'}));
 assert.equal(normalizeBotProfile({name:'Scout'}).debugEnabled,undefined);
});

test('debug mode is opt-in, persisted per bot, bounded separately, and ignores arbitrary event text',async()=>{
 const store=await testStore();
 const metadata={phase:'model',state:'failed',operation:'model:2',httpStatus:400,taskId:'task-debug',headers:'SECRET'};
 await store.event('scout','debug','SECRET',metadata);assert.equal((await store.events('scout')).length,0);
 await store.updateBotProfile('scout',{name:'Scout',debugEnabled:true});
 for(let i=0;i<202;i++)await store.event('scout','debug','SECRET',{...metadata,turn:i});
 await store.event('scout','system','Normal event');
 const events=await store.events('scout'),traces=events.filter(e=>e.kind==='debug');
 assert.equal(traces.length,200);assert.equal(events.length,201);assert.equal(traces[0].trace.turn,2);assert.doesNotMatch(JSON.stringify(traces),/SECRET|headers/);
 await store.updateBotProfile('scout',{name:'Scout',debugEnabled:false});
 await store.event('scout','debug','ignored',metadata);assert.equal((await store.events('scout')).length,201);
 assert.equal((await store.events('maker')).length,0);
});

test('debug operation traces identify model failure and never replay it or run tools',async()=>{
 for(const debugEnabled of [false,true]){
  const events=[];let requests=0;
  await assert.rejects(runAgent({getState:async()=>({mode:'agent',epoch:0,prompt:'SECRET',bot:{debugEnabled}}),event:async(kind,content,metadata)=>events.push({kind,content,metadata}),action:()=>assert.fail('No computer action'),tool:()=>assert.fail('No tool'),modelRequest:async(_messages,_state,{onDiagnostic})=>{requests++;await onDiagnostic({phase:'model',state:'failed',httpStatus:400,code:'model_rejected'});throw Error('SECRET provider error');}}));
  assert.equal(requests,1);const traces=events.filter(e=>e.kind==='debug');assert.equal(traces.length,debugEnabled?3:0);
  if(debugEnabled){assert.equal(traces[1].metadata.httpStatus,400);assert.equal(traces[2].metadata.operation,'model:0');assert.doesNotMatch(JSON.stringify(traces),/SECRET/);}
 }
});
