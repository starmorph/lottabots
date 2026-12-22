import test from 'node:test';import assert from 'node:assert/strict';
import {createModelClient} from '../src/providers/model.ts';import {runAgent,availableTools} from '../src/agent.ts';
const env={MODEL_PROVIDER:'openai',MODEL_AUTH_MODE:'workload-identity',RENDER:'true',OPENAI_IDENTITY_PROVIDER_ID:'idp_fake',OPENAI_SERVICE_ACCOUNT_ID:'svc_fake',OPENAI_IDENTITY_TOKEN_FILE:'/fake/token'};
function response(output){return new Response(`data: ${JSON.stringify({type:'response.completed',response:{id:'resp_fake',model:'gpt-6.1-sol',status:'completed',output}})}\n\n`,{headers:{'content-type':'text/event-stream'}})}
test('multiple native computer turns send only computer screenshot outputs and retain call/result pairs',async()=>{
 const requests=[],actions=[];const state={mode:'agent',epoch:1,prompt:'Inspect the screen',enabledTools:['computer'],desktop:{status:'ready'}};
 const model=createModelClient({env,credentials:{getHeaders:async()=>({}),invalidate(){}},fetch:async(_url,init)=>{
  const body=JSON.parse(init.body);requests.push(body);const outputs=body.input.filter(item=>item.type==='computer_call_output');
  if(outputs.length)assert.equal(body.input.flatMap(item=>Array.isArray(item.content)?item.content:[]).filter(part=>part.type==='input_image').length,0,'Redundant image inputs must not accompany native computer outputs');
  const n=requests.length;return n<3?response([{type:'computer_call',id:`cu_${n}`,call_id:`call_${n}`,status:'completed',actions:[{type:'screenshot'}],pending_safety_checks:[]}]):response([{type:'message',id:'msg_done',role:'assistant',status:'completed',content:[{type:'output_text',text:'Done',annotations:[]}]}]);
 }});
 assert.equal(await runAgent({getState:async()=>state,event:async()=>{},action:async input=>{actions.push(input);return {jpeg:'aW1hZ2U='}},tool:()=>assert.fail(),modelRequest:(messages,current)=>model({messages,tools:availableTools(current),system:'Inspect'})}),'Done');
 assert.equal(requests.length,3);assert.deepEqual(requests[2].input.filter(i=>i.type==='computer_call').map(i=>i.call_id),['call_1','call_2']);assert.deepEqual(requests[2].input.filter(i=>i.type==='computer_call_output').map(i=>i.call_id),['call_1','call_2']);
 assert.equal(actions.length,3,'Initial observation plus one screenshot per native call; no duplicate observations');
});
