import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelClient, authenticatedModelFetch } from '../src/providers/model.ts';
import { createModelCredentials, validateModelAuthConfig } from '../src/providers/credentials.ts';
import { deploymentModel, providerEnvironment, taskModel } from '../src/providers/configuration.ts';
import { normalizeModelSelection } from '../shared/contracts/model-settings.ts';
import { record } from '../shared/contracts/validation.ts';
import { CORE_TOOL_IDS, effectiveToolPolicy, assertToolAllowed } from '../shared/contracts/tool-capability.ts';
import { diagnosticTools, verifyModelTools } from '../src/providers/tool-diagnostics.ts';
import { usageReport } from '../src/providers/model-usage.ts';
import { debugTrace } from '../shared/contracts/debug-trace.ts';
import { recoveryModelConfiguration, initialRecovery } from '../src/recovery/service.ts';
import { ModelRequestError } from '../src/providers/model-failure.ts';
import type { TranscriptMessage, ModelInput } from '../shared/contracts/model.ts';

const selection = {provider: 'openrouter', model: 'openai/gpt-5.2'} as const;
const env = {MODEL_PROVIDER:'openai', MODEL_AUTH_MODE:'workload-identity', OPENROUTER_API_KEY:'router-fixture-secret', OPENAI_API_KEY:'other-secret', ANTHROPIC_API_KEY:'another-secret',RENDER:'true'};
const user = (text:string):TranscriptMessage => ({role:'user',content:[{type:'text',text}]});
const request = (messages:TranscriptMessage[]=[user('Hello')]):ModelInput => ({messages,system:'Help.',tools:diagnosticTools('openrouter')});
const outputText = {type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'Done',annotations:[]}]};
const call = {type:'function_call',id:'fc_fixture',call_id:'call_fixture',name:'list_artifacts',arguments:'{}',status:'completed'};
function response(output:unknown[]=[outputText],status='completed') {
  return new Response(`data: ${JSON.stringify({type:`response.${status}`,response:{id:'resp_fixture',model:selection.model,status,output,usage:{input_tokens:10,output_tokens:2,total_tokens:12},...(status==='incomplete'?{incomplete_details:{reason:'max_output_tokens'}}:{})}})}\n\n`,{headers:{'content-type':'text/event-stream'}});
}

test('OpenRouter auth is explicit, independent of deployment auth, and never falls back to another key',async()=>{
  const scoped=providerEnvironment('openrouter',env);
  assert.deepEqual(validateModelAuthConfig(scoped),{provider:'openrouter',mode:'api-key'});
  assert.deepEqual(await createModelCredentials({env:scoped}).getHeaders(),{Authorization:'Bearer router-fixture-secret'});
  assert.equal(env.MODEL_AUTH_MODE,'workload-identity');
  assert.throws(()=>validateModelAuthConfig({...scoped,OPENROUTER_API_KEY:undefined}),/OPENROUTER_API_KEY/);
  assert.throws(()=>validateModelAuthConfig(providerEnvironment('openrouter',{...env,OPENROUTER_AUTH_MODE:'workload-identity'})),/API-key/);
  assert.deepEqual(deploymentModel({MODEL_PROVIDER:'openrouter'}),selection);
  assert.deepEqual(deploymentModel({MODEL_PROVIDER:'openrouter',OPENROUTER_MODEL:'anthropic/claude-sonnet-4.6'}),{provider:'openrouter',model:'anthropic/claude-sonnet-4.6'});
  for(const model of ['gpt-5.2','openrouter/auto','openrouter/free','openai/gpt-5.2:online','@preset','https://evil.test','a/b/c','a/b:thinking'])
    assert.throws(()=>normalizeModelSelection({...selection,model}));
  assert.equal(normalizeModelSelection({...selection,model:'qwen/qwen3:free'}).model,'qwen/qwen3:free');
});

test('OpenRouter uses the Responses adapter with isolated auth, strict routing, media and replay',async()=>{
  const bodies:Record<string,unknown>[]=[];
  const model=createModelClient({env,selection,fetch:async(url,init)=>{
    assert.equal(String(url),'https://openrouter.ai/api/v1/responses');
    const headers=new Headers(init?.headers);
    assert.equal(headers.get('authorization'),'Bearer router-fixture-secret');
    for(const header of ['x-api-key','openai-organization','openai-project']) assert.equal(headers.has(header),false);
    assert.equal(init?.redirect,'error');
    const body:unknown=JSON.parse(String(init?.body));bodies.push(record(body));
    assert.doesNotMatch(JSON.stringify(body),/router-fixture-secret|other-secret|another-secret|transport-managed/);
    return response(bodies.length===1?[call]:[outputText]);
  }});
  const messages:TranscriptMessage[]=[user('Inspect files')];
  messages[0].content.push({type:'image',source:{type:'base64',media_type:'image/png',data:'aW1hZ2U='}});
  const first=await model(request(messages));
  assert.equal(first.stop_reason,'tool_use');
  assert.deepEqual(first.content,[{type:'tool_use',id:'call_fixture',name:'list_artifacts',input:{}}]);
  assert.equal(usageReport(first.usage).provider,'openrouter');
  assert.equal(first.usage?.totalTokens,12);
  assert.equal(bodies[0].model,selection.model);
  assert.equal(bodies[0].store,false);
  assert.equal(bodies[0].parallel_tool_calls,false);
  assert.deepEqual(bodies[0].provider,{allow_fallbacks:false,require_parameters:true});
  assert.equal(bodies[0].previous_response_id,undefined);
  assert.equal(bodies[0].models,undefined);
  assert.match(JSON.stringify(bodies[0].input),/data:image\/png;base64,aW1hZ2U=/);
  const tools=bodies[0].tools;assert.ok(Array.isArray(tools));
  assert.ok(tools.length>20);
  assert.ok(tools.every(tool=>record(tool).type==='function'));
  messages.push({role:'assistant',content:first.content,modelMessages:first.modelMessages},{role:'user',content:[{type:'tool_result',tool_use_id:'call_fixture',content:'[]'}]});
  assert.equal((await model(request(messages))).stop_reason,'end_turn');
  assert.match(JSON.stringify(bodies[1].input),/function_call_output/);
  assert.match(JSON.stringify(bodies[1].input),/call_fixture/);
  await model(request([user('Different task')]));
  assert.doesNotMatch(JSON.stringify(bodies[2].input),/call_fixture|Inspect files/);
});

test('OpenRouter rejects transport escapes, unsupported native tools and malformed or incomplete output',async()=>{
  const credentials=createModelCredentials({env:providerEnvironment('openrouter',env)});
  const transport=authenticatedModelFetch({provider:'openrouter',credentials,fetch:async()=>assert.fail('No network')});
  for(const url of ['https://api.openai.com/v1/responses','https://openrouter.ai/api/v1/chat/completions','https://evil.test/api/v1/responses'])
    await assert.rejects(transport(url,{method:'POST',body:'{}'}),ModelRequestError);
  await assert.rejects(transport('https://openrouter.ai/api/v1/responses',{method:'GET'}));
  const model=createModelClient({env,selection,fetch:async()=>assert.fail('No request for unavailable tools')});
  for(const name of ['web_search','computer','start_computer','coding_agent'])
    await assert.rejects(model({...request(),tools:[{name}]}),ModelRequestError);
  for(const result of [()=>response([call],'incomplete'),()=>new Response('data: {"type":"response.created"}\n\n',{headers:{'content-type':'text/event-stream'}}),()=>response([{...call,arguments:'bad-json'}]),()=>response([{...call,name:'coding_agent'}])])
    await assert.rejects(createModelClient({env,selection,fetch:async()=>result()})(request()),ModelRequestError);
});

test('OpenRouter errors retain provider and numeric diagnostics without secret bodies or SDK retries',async()=>{
  for(const status of [401,402,429,503]){
    let calls=0;const traces:unknown[]=[];
    const model=createModelClient({env,selection,fetch:async()=>{calls++;return new Response('router-fixture-secret other-secret',{status});}});
    await assert.rejects(model({...request(),onDiagnostic:value=>{traces.push(debugTrace(value));}}),error=>{
      assert.ok(error instanceof ModelRequestError);assert.equal(error.provider,'openrouter');assert.equal(error.httpStatus,status);
      assert.doesNotMatch(error.stack??'',/secret/);return true;
    });
    assert.equal(calls,1);assert.equal(record(traces[0]).provider,'openrouter');assert.doesNotMatch(JSON.stringify(traces),/secret/);
  }
  assert.deepEqual(await verifyModelTools({env,selection,fetch:async()=>response()}),{ok:true,toolCount:diagnosticTools('openrouter').length});
});

test('provider capability restrictions use the task snapshot and retain grants for future tasks',()=>{
  const bot={enabledTools:[...CORE_TOOL_IDS],toolPolicyVersion:1,toolPolicyRevision:1,modelSelection:{provider:'anthropic',model:'claude-sonnet-4-6'}};
  const task={modelConfiguration:{...selection,protocolVersion:1},toolPolicy:{version:1,catalogVersion:1,botRevision:1,enabledTools:[...CORE_TOOL_IDS]}};
  const allowed=effectiveToolPolicy(task,bot);
  for(const capability of ['computer','coding','web_search'] as const) assert.equal(allowed.includes(capability),false);
  for(const name of ['computer','start_computer','capture_screenshot','coding_agent','web_search']) assert.throws(()=>assertToolAllowed(task,bot,name),/not enabled/);
  for(const name of ['run_command','list_artifacts','read_webpage','call_connector_tool']) assert.doesNotThrow(()=>assertToolAllowed(task,bot,name));
  assert.deepEqual(effectiveToolPolicy({...task,modelConfiguration:{provider:'openai',model:'gpt-6.1-sol',protocolVersion:1}},{...bot,modelSelection:selection}),[...CORE_TOOL_IDS].sort());
  assert.deepEqual(recoveryModelConfiguration(task.modelConfiguration),task.modelConfiguration);
  assert.deepEqual(taskModel({modelConfiguration:undefined,recovery:initialRecovery(task.modelConfiguration)}),task.modelConfiguration);
});
