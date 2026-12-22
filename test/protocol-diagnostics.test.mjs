import test from 'node:test';import assert from 'node:assert/strict';
import {modelErrorDetails} from '../shared/contracts/model-error.ts';
import {diagnoseComputerProtocol} from '../src/providers/protocol-diagnostics.ts';
import {debugTrace} from '../shared/contracts/debug-trace.ts';
const env={MODEL_PROVIDER:'openai',MODEL_AUTH_MODE:'workload-identity',RENDER:'true',OPENAI_IDENTITY_PROVIDER_ID:'idp_fake',OPENAI_SERVICE_ACCOUNT_ID:'svc_fake',OPENAI_IDENTITY_TOKEN_FILE:'/fake/token'};
const credentials={getHeaders:async()=>({Authorization:'Bearer SECRET'}),invalidate(){}};
test('synthetic probe identifies an HTTP-200 stream failure without returning provider prose',async()=>{
 const result=await diagnoseComputerProtocol({env,credentials,fetch:async()=>new Response('data: '+JSON.stringify({type:'response.failed',response:{status:'failed',error:{code:'server_error',message:'SECRET'},output:[]}})+'\n\n',{headers:{'content-type':'text/event-stream'}})});
 assert.equal(result.ok,false);
 assert.deepEqual(result.attempts[0].streamEvents,['response.failed']);
 assert.equal(result.attempts[0].requestedStream,true);
 assert.equal(result.attempts[0].responseStatus,'failed');
 assert.deepEqual(result.attempts[0].failure,{providerCode:'server_error'});
 assert.doesNotMatch(JSON.stringify(result),/SECRET/);
});
function response(output){return new Response(`data: ${JSON.stringify({type:'response.completed',response:{id:'resp_fake',model:'gpt-6.1-sol',status:'completed',output,usage:{input_tokens:1,output_tokens:1,total_tokens:2}}})}\n\n`,{headers:{'content-type':'text/event-stream'}})}
test('validation diagnostics preserve only known codes and schema field paths',()=>{
 const detail=modelErrorDetails({error:{type:'invalid_request_error',code:'unknown_parameter',param:'input[5].output.detail',message:'Unknown parameter: SECRET',authorization:'SECRET'}});
 assert.deepEqual(detail,{providerCode:'unknown_parameter',providerType:'invalid_request_error',parameter:'input[5].output.detail',reason:'unknown_parameter'});
 assert.deepEqual(debugTrace({phase:'model',state:'failed',...detail}),{phase:'model',state:'failed',...detail});
 for(const param of ['SECRET','input.SECRET','input[999999].type','input[0].custom_secret','https://secret.example'])assert.equal(modelErrorDetails({param,code:'SECRET',type:'SECRET'}).parameter,undefined);
 assert.doesNotMatch(JSON.stringify(detail),/SECRET/);
});
for(const reject of [false,true])test(`synthetic computer probe ${reject?'captures rejection':'completes'} without tools or user content`,async()=>{
 let count=0;
 const result=await diagnoseComputerProtocol({env,credentials,fetch:async(_url,init)=>{
  count++;const body=JSON.parse(init.body);assert.equal(body.store,false);assert(body.tools.some(t=>t.type==='computer'));
  if(count===1||count===2&&!reject)return response([{type:'computer_call',id:`cu_${count}`,call_id:`call_${count}`,status:'completed',actions:[{type:'screenshot'}],pending_safety_checks:[]}]);
  assert.equal(count,reject?2:3);assert(body.input.some(i=>i.type==='computer_call_output'&&i.output.image_url.startsWith('data:image/jpeg;base64,')));
  return reject?Response.json({error:{type:'invalid_request_error',code:'unknown_parameter',param:'input[3].output.detail',message:"Unknown parameter: 'SECRET'"}},{status:400}):response([{type:'message',id:'msg_fake',role:'assistant',status:'completed',content:[{type:'output_text',text:'Done',annotations:[]}]}]);
 }});
 assert.equal(count,reject?2:3);assert.equal(result.ok,!reject);assert.doesNotMatch(JSON.stringify(result),/SECRET|base64|image_url/);
 if(reject)assert.equal(result.attempts[1].parameter,'input[3].output.detail');
});
