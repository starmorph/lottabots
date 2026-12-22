import test from 'node:test';
import assert from 'node:assert/strict';
import {testStore} from './database.mjs';
import {createApp} from '../src/server.ts';
import {listen} from '../src/hosted.ts';
import {executeBotTask} from '../src/task-worker.ts';

test('authenticated HTTP recovery continues a committed tool turn without repeating its model call or artifact',async t=>{
 const store=await testStore(),appUrl='https://bots.example',bridgeSecret='b'.repeat(40);
 store.defaultModel={provider:'openai',model:'fixture'};
 const app=await createApp({password:'fixture-password-long',appUrl,publicUrl:appUrl,port:0,seconds:600,bridgeSecret,agentConfigured:true},{dispatch:async()=> 'fixture',terminate:async()=>{}},store);
 t.after(async()=>{await app.close();await store.close();});
 const base=`http://127.0.0.1:${await listen(app.server,0)}`;
 const post=(path,value,headers={})=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(value)});
 const login=await post('/login',{password:'fixture-password-long'},{Origin:appUrl});const cookie=login.headers.get('set-cookie').split(';')[0];
 const submitted=await post('/api/bots/scout/tasks',{prompt:'Save a summary',requestId:'recovery-http'},{Origin:appUrl,Cookie:cookie});assert.equal(submitted.status,202);
 const {id}=await submitted.json();await app.lab.pump('scout');
 const request=async(op,input)=>{
  const response=await post(`/internal/tasks/${id}/${op}`,input,{Authorization:`Bearer ${bridgeSecret}`});const value=await response.json();assert.equal(response.status,200,value.error);return value;
 };
 const run=async(stepTurn,modelRequest)=>executeBotTask({taskId:id,attemptId:(await store.task(id)).attemptId,durable:true,modelIdentity:{provider:'openai',model:'fixture'},stepTurn,request,modelRequest});
 assert.equal((await post(`/internal/tasks/${id}/recovery`,{phase:'load'})).status,401);
 await run(0,async()=>({content:[{type:'tool_use',id:'saved',name:'save_artifact',input:{name:'summary.md',content:'CONFIRMED_FILE'}}],stop_reason:'tool_use'}));
 await store.recover();
 const state=await(await fetch(base+'/api/state',{headers:{Cookie:cookie}})).json();const task=state.bots.find(b=>b.id==='scout').tasks.find(task=>task.id===id);assert.equal(task.recovery.canResume,true);
 assert.equal((await post(`/api/tasks/${id}/resume`,{revision:task.recovery.revision},{Cookie:cookie,Origin:'https://other.example'})).status,403);
 assert.equal((await post(`/api/tasks/${id}/resume`,{revision:task.recovery.revision},{Cookie:cookie,Origin:appUrl})).status,200);
 await app.lab.pump('scout');
 await run(0,async()=>{throw new Error('Completed turn must not run again');});
 await run(1,async()=>({content:[{type:'text',text:'Summary saved.'}],stop_reason:'end_turn'}));
 assert.equal((await store.task(id)).status,'completed');assert.equal((await store.artifacts()).length,1);
});
