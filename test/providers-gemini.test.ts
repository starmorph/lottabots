import test from 'node:test';
import assert from 'node:assert/strict';
import {createModelClient} from '../src/providers/model.ts';
import {createModelCredentials,validateModelAuthConfig} from '../src/providers/credentials.ts';
import {providerEnvironment} from '../src/providers/configuration.ts';
import {ModelRequestError} from '../src/providers/model-failure.ts';
import {record} from '../shared/contracts/validation.ts';
import type {ModelInput,TranscriptMessage} from '../shared/contracts/model.ts';
import {qualifiedSelection} from '../src/providers/catalog.ts';
import {fixtureCatalog} from './helpers/model-catalog.ts';
const selected={provider:'gemini',model:'gemini-3.8-flash'} as const;
const selection=qualifiedSelection(selected,fixtureCatalog(selected));
const env={MODEL_PROVIDER:'openai',GEMINI_API_KEY:'gemini-secret',OPENAI_API_KEY:'other-secret'};
const user=(text:string):TranscriptMessage=>({role:'user',content:[{type:'text',text}]});
const request=(messages=[user('Inspect this')]):ModelInput=>({system:'Help',messages,tools:[{name:'computer',input_schema:{type:'object',properties:{action:{type:'string'}}}}]});
function stream(parts:unknown[],finish='STOP',usage:unknown={promptTokenCount:10,candidatesTokenCount:2,thoughtsTokenCount:3,totalTokenCount:15}) {
  const frames=[{candidates:[{content:{role:'model',parts}}]},{candidates:[{finishReason:finish}],usageMetadata:usage}];
  const bytes=new TextEncoder().encode(frames.map(v=>`data: ${JSON.stringify(v)}\r\n\r\n`).join(''));
  // Exercise split UTF-8 and CRLF boundaries.
  return new Response(new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=3)c.enqueue(bytes.slice(i,i+3));c.close();}}),{headers:{'content-type':'text/event-stream'}});
}
test('Gemini authentication is isolated and rejects absent keys or unsupported auth modes',async()=>{
  const scoped=providerEnvironment('gemini',env);
  assert.deepEqual(validateModelAuthConfig(scoped),{provider:'gemini',mode:'api-key'});
  assert.deepEqual(await createModelCredentials({env:scoped}).getHeaders(),{'x-goog-api-key':'gemini-secret'});
  assert.throws(()=>validateModelAuthConfig({...scoped,GEMINI_API_KEY:''}),/GEMINI_API_KEY/);
  assert.throws(()=>validateModelAuthConfig({...scoped,MODEL_AUTH_MODE:'workload-identity'}),/API-key/);
});
test('Gemini replays exact signed parts, call IDs and media within one task, with usage',async()=>{
  const sent:Record<string,unknown>[]=[];
  const signature={functionCall:{id:'call_1',name:'computer',args:{action:'screenshot'}},thoughtSignature:'opaque-signed-by-provider'};
  const model=createModelClient({selection,env,fetch:async(url,init)=>{
    assert.equal(String(url),'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse');
    assert.equal(new Headers(init?.headers).get('x-goog-api-key'),'gemini-secret');
    assert.equal(new Headers(init?.headers).has('authorization'),false);assert.equal(init?.redirect,'error');
    sent.push(record(JSON.parse(String(init?.body))));
    return stream(sent.length===1?[{text:'private reasoning',thought:true},signature]:[{text:'Voilà.'}]);
  }});
  const messages=[user('Inspect this')];messages[0].content.push({type:'image',source:{type:'base64',media_type:'image/png',data:'aW1hZ2U='}});
  const usage:unknown[]=[];const first=await model({...request(messages),onUsage:u=>{usage.push(u);}});
  assert.equal(first.stop_reason,'tool_use');assert.deepEqual(first.content,[{type:'tool_use',id:'call_1',name:'computer',input:{action:'screenshot'}}]);
  assert.deepEqual(usage,[{provider:'gemini',model:selected.model,known:true,inputTokens:10,outputTokens:5,totalTokens:15,reasoningTokens:3}]);
  messages.push({role:'assistant',content:first.content,modelMessages:first.modelMessages},{role:'user',content:[{type:'tool_result',tool_use_id:'call_1',content:[{type:'image',source:{type:'base64',media_type:'image/jpeg',data:'c2NyZWVu'}},{type:'text',text:'screen'}]}]});
  assert.equal((await model(request(messages))).stop_reason,'end_turn');
  const contents=sent[1].contents;assert.ok(Array.isArray(contents));assert.deepEqual(record(contents[1]).parts,[{text:'private reasoning',thought:true},signature]);
  assert.match(JSON.stringify(contents[2]),/functionResponse.*call_1.*inlineData/);
  await model(request([user('Another task')]));assert.doesNotMatch(JSON.stringify(sent[2]),/call_1|opaque-signed|private reasoning/);
  assert.doesNotMatch(JSON.stringify(sent),/gemini-secret|other-secret/);
});
test('Gemini rejects incomplete, unsafe, unknown, forbidden or malformed calls and never retries transport',async()=>{
  for(const [parts,finish] of [
    [[{functionCall:{name:'computer',args:{}}}],'MAX_TOKENS'],
    [[{text:'blocked'}],'SAFETY'],
    [[{functionCall:{name:'ungranted',args:{}}}],'STOP'],
    [[{functionCall:{name:'computer',args:'malformed'}}],'STOP'],
    [[{text:'x',executableCode:{code:'unsafe'}}],'STOP'],
  ] as const){
    let calls=0,reported=0;
    await assert.rejects(createModelClient({selection,env,fetch:async()=>{calls++;return stream([...parts],finish);}})({...request(),onUsage:()=>{reported++;}}),ModelRequestError);
    assert.equal(calls,1);assert.equal(reported,1);
  }
  await assert.rejects(createModelClient({selection,env,fetch:async()=>stream([{functionCall:{name:'computer',args:{}}}])})({...request(),toolChoice:'none'}),ModelRequestError);
  for(const status of [401,429,503]){
    let calls=0;const traces:unknown[]=[];
    await assert.rejects(createModelClient({selection,env,fetch:async()=>{calls++;return new Response('gemini-secret',{status});}})({...request(),onDiagnostic:d=>{traces.push(d);}}),e=>{assert.ok(e instanceof ModelRequestError);assert.equal(e.httpStatus,status);assert.doesNotMatch(e.message,/secret/);return true;});
    assert.equal(calls,1);assert.doesNotMatch(JSON.stringify(traces),/secret/);
  }
  await assert.rejects(createModelClient({selection,env,fetch:async()=>stream([{text:'Done'}])})({...request(),onUsage:()=>{throw new Error('receipt lost');}}),e=>e instanceof ModelRequestError&&e.kind==='callback');
});
