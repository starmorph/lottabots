import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { testStore } from './database.mjs';
import { createApp } from '../src/server.ts';
import { executeBotTask } from '../src/task-worker.ts';
import { availableTools } from '../src/agent.ts';

test('HTTP plugin setup, MCP discovery and a real agent loop use bot grants without compute',async t=>{
  const store=await testStore(),calls=[],dispatches=[];let loseReply=false;
  const config={port:0,password:'long-test-password',bridgeSecret:'b'.repeat(40),publicUrl:'https://app.example',agentConfigured:true,seconds:600};
  const app=await createApp(config,{dispatch:async(...args)=>{dispatches.push(args);return 'fake-run';},terminate:async()=>{},connections:{fetch:async(url,init)=>{
    assert.equal(url,'https://tools.example/mcp');const request=JSON.parse(init.body);calls.push(request.method);
    if(loseReply&&request.method==='tools/call')throw new Error('lost reply');
    if(request.method==='notifications/initialized')return new Response(null,{status:202});
    const result=request.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}}}:request.method==='tools/list'?{tools:[{name:'lookup',description:'Look up a note',inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false},annotations:{readOnlyHint:true}}]}:{content:[{type:'text',text:'A connected note'}]};
    return Response.json({jsonrpc:'2.0',id:request.id,result});
  }}},store);
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');config.port=app.server.address().port;
  const base=`http://127.0.0.1:${config.port}`;
  t.after(async()=>{await app.close();await store.close();});
  let cookie='';
  const request=(path,body)=>fetch(base+path,{method:body===undefined?'GET':'POST',headers:{Cookie:cookie,...(body===undefined?{}:{Origin:base,'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
  assert.equal((await request('/api/connections')).status,401);
  const login=await request('/login',{password:config.password});cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/plugins/install',{pluginId:'custom-mcp'})).status,200);
  const created=await request('/api/connections',{pluginId:'custom-mcp',definitionId:'custom',endpoint:'https://tools.example/mcp',authProfile:'none',trusted:true});
  assert.equal(created.status,201);const connection=await created.json();assert.deepEqual(calls,[]);
  const connected=await request(`/api/connections/${connection.id}/connect`,{});assert.equal(connected.status,200);
  assert.deepEqual(calls,['initialize','notifications/initialized','tools/list']);
  const state=await (await request('/api/connections')).json();assert.equal(state.connections[0].tools[0].effect,'read');
  assert.equal((await request(`/api/connections/${connection.id}/grants`,{botId:'scout',tools:['lookup'],allowWrites:false})).status,200);
  assert.equal((await app.connections.toolsForBot('maker')).length,0);
  const submitted=await app.lab.submit('scout','Read the connected note');await app.lab.pump('scout');const task=await store.task(submitted.id);
  const methods={claim:'claimRun',context:'taskContext',tool:'taskTool',event:'taskEvent',finish:'finishRun'};let turn=0;
  const result=await executeBotTask({taskId:task.id,attemptId:task.attemptId,request:(op,input)=>app.lab[methods[op]](task.id,input),modelRequest:async(messages,context)=>{
    assert.equal(context.desktop,null);assert.ok(availableTools(context).some(t=>t.name==='call_connector_tool'));
    if(!turn++)return {content:[{type:'tool_use',id:'connected-read',name:'call_connector_tool',input:{connectionId:connection.id,toolName:'lookup',args:{query:'hello'}}}]};
    assert.match(JSON.stringify(messages),/A connected note/);return {stop_reason:'end_turn',content:[{type:'text',text:'Read the connected note.'}]};
  }});
  assert.equal(result.text,'Read the connected note.');assert.deepEqual(dispatches.map(d=>d[0]),['run-bot']);assert.equal(app.lab.sessions.size,0);
  assert.equal(calls.filter(c=>c==='tools/call').length,1);
  const receipt=(await store.query('SELECT state FROM connector_operations'))[0];assert.equal(receipt.state,'completed');
  loseReply=true;
  const uncertain=await app.lab.submit('scout','Read another note');await app.lab.pump('scout');const next=await store.task(uncertain.id);let modelCalls=0;
  await assert.rejects(executeBotTask({taskId:next.id,attemptId:next.attemptId,request:(op,input)=>app.lab[methods[op]](next.id,input),modelRequest:async()=>{
    modelCalls++;return {content:[{type:'tool_use',id:`uncertain-${modelCalls}`,name:'call_connector_tool',input:{connectionId:connection.id,toolName:'lookup',args:{query:'next'}}}]};
  }}),/no longer owns/);
  assert.equal(modelCalls,1,'An uncertain action pauses the task before the model can retry with a new call ID');
  assert.equal((await store.bot('scout')).paused,true);assert.equal(calls.filter(c=>c==='tools/call').length,2);
  assert.equal((await store.query("SELECT state FROM connector_operations WHERE task_id=$1",[next.id]))[0].state,'unknown');
  assert.equal((await request('/api/auth/logout',{})).status,200);
  assert.equal((await request('/api/connections')).status,401);
  await assert.rejects(app.connections.check(connection.id),/Connect this service/);
});
