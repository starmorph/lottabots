import test from 'node:test';import assert from 'node:assert/strict';
import {modelUsage} from '../src/providers/model-usage.ts';
import {createModelClient} from '../src/providers/model.ts';
const labels={provider:'openai',model:'gpt-6.1-sol'};
test('usage keeps only valid numeric billing fields and treats absent counts as unknown',()=>{
 const usage=modelUsage([{inputTokens:10,outputTokens:4,totalTokens:14,cachedInputTokens:3,reasoningTokens:2,secret:'canary'}],{...labels,leftover:{providerUsageDetails:{token:'canary'},cost:99}});
 assert.deepEqual(usage,{...labels,known:true,inputTokens:10,outputTokens:4,totalTokens:14,cachedInputTokens:3,reasoningTokens:2});
 for(const input of [undefined,[],{},[{inputTokens:1}],{promptTokens:-1,completionTokens:1,totalTokens:0},{promptTokens:1,completionTokens:NaN,totalTokens:1}])assert.deepEqual(modelUsage(input,labels),{...labels,known:false});
});
const request={messages:[{role:'user',content:[{type:'text',text:'Hello'}]}],tools:[],system:'Help.',taskId:'usage-test'};
function client(fetch){return createModelClient({env:{MODEL_PROVIDER:'openai',MODEL_AUTH_MODE:'workload-identity',RENDER:'true',OPENAI_IDENTITY_PROVIDER_ID:'fake',OPENAI_SERVICE_ACCOUNT_ID:'fake',OPENAI_IDENTITY_TOKEN_FILE:'/fake'},credentials:{getHeaders:async()=>({Authorization:'Bearer fake'}),invalidate(){}},fetch})}
function stream(){return new Response('data: '+JSON.stringify({type:'response.completed',response:{id:'resp_usage',model:'gpt-6.1-sol',status:'completed',output:[{type:'message',id:'msg_usage',role:'assistant',status:'completed',content:[{type:'output_text',text:'Hi',annotations:[]}]}],usage:{input_tokens:10,output_tokens:4,total_tokens:14,input_tokens_details:{cached_tokens:3},output_tokens_details:{reasoning_tokens:2}}}})+'\n\n',{headers:{'content-type':'text/event-stream'}})}
test('successful model call reports usage before returning executable results',async()=>{
 const reports=[];const result=await client(async()=>stream())({...request,onUsage:async usage=>reports.push(usage)});
 assert.equal(reports.length,1);assert.equal(result.usage.known,true);assert.equal(result.usage.inputTokens,10);assert.equal(result.usage.outputTokens,4);assert.deepEqual(reports[0],result.usage);
});
test('lost response reports unknown once without retry or raw provider data',async()=>{
 let requests=0;const reports=[];
 await assert.rejects(client(async()=>{requests++;throw new Error('secret-canary')})({...request,onUsage:async usage=>reports.push(usage)}),error=>{assert.equal(error.usage.known,false);assert.doesNotMatch(error.stack,/secret-canary/);return true});
 assert.equal(requests,1);assert.deepEqual(reports,[{...labels,known:false}]);
});
test('accounting failure blocks returning tool-capable response and does not replay callback',async()=>{
 let calls=0;await assert.rejects(client(async()=>stream())({...request,onUsage:async()=>{calls++;throw new Error('receipt lost')}}),error=>error.usage.known===true);assert.equal(calls,1);
});
