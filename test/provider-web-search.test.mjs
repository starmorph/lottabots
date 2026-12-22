import test from 'node:test';
import assert from 'node:assert/strict';
import {createModelClient} from '../src/providers/model.ts';
import {availableTools,runAgent} from '../src/agent.ts';

const sse=events=>new Response(events.map(event=>`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
const citation={type:'url_citation',url:'https://example.com/source',title:'Source [one]',start_index:5,end_index:18};
const textOutput={type:'message',id:'msg_search',role:'assistant',status:'completed',content:[{type:'output_text',text:'Fact. citeturn0',annotations:[citation]}]};
function openai(){return sse([{type:'response.completed',response:{id:'resp_search',model:'gpt-6.1-sol',status:'completed',output:[{type:'web_search_call',id:'ws_search',status:'completed',action:{type:'search',query:'example',sources:[{type:'url',url:citation.url}]}},textOutput],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}]);}
function anthropic(){return sse([
  {type:'message_start',message:{id:'msg_search',type:'message',role:'assistant',content:[],model:'claude-sonnet-4-6',stop_reason:null,usage:{input_tokens:10,output_tokens:0}}},
  {type:'content_block_start',index:0,content_block:{type:'server_tool_use',id:'srv_search',name:'web_search',input:{}}},
  {type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"query":"example"}'}},
  {type:'content_block_stop',index:0},
  {type:'content_block_start',index:1,content_block:{type:'web_search_tool_result',tool_use_id:'srv_search',content:[{type:'web_search_result',url:citation.url,title:'Source one',encrypted_content:'opaque-evidence',page_age:'today'}]}},
  {type:'content_block_stop',index:1},
  {type:'content_block_start',index:2,content_block:{type:'text',text:''}},
  {type:'content_block_delta',index:2,delta:{type:'text_delta',text:'Fact.'}},
  {type:'content_block_delta',index:2,delta:{type:'citations_delta',citation:{type:'web_search_result_location',url:citation.url,title:'Source [one]',cited_text:'Fact.',encrypted_index:'opaque-index'}}},
  {type:'content_block_stop',index:2},
  {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}},
  {type:'message_stop'},
]);}
function client(provider,fetch){return createModelClient({env:provider==='openai'?{MODEL_PROVIDER:provider,MODEL_AUTH_MODE:'workload-identity',RENDER:'true',OPENAI_IDENTITY_PROVIDER_ID:'fake',OPENAI_SERVICE_ACCOUNT_ID:'fake',OPENAI_IDENTITY_TOKEN_FILE:'/fake'}:{MODEL_PROVIDER:provider,MODEL_AUTH_MODE:'api-key',ANTHROPIC_API_KEY:'fake'},credentials:{getHeaders:async()=>provider==='openai'?{Authorization:'Bearer fake'}:{'x-api-key':'fake'},invalidate(){}},fetch});}
test('native search is opt-in, independent of computer access',()=>{
  assert.equal(availableTools({}).some(t=>t.name==='web_search'),false);
  const tools=availableTools({enabledTools:['web_search']});
  assert.equal(tools.some(t=>t.name==='web_search'),true);
  assert.equal(tools.some(t=>t.name==='computer'||t.name==='start_computer'),false);
});
for(const provider of ['openai','anthropic'])test(`${provider}: native search stays provider-side, cites sources and preserves evidence for replay`,async()=>{
  const requests=[],activities=[];
  const model=client(provider,async(_url,init)=>{requests.push(JSON.parse(init.body));return provider==='openai'?openai():anthropic();});
  const state={mode:'agent',stopped:false,epoch:0,prompt:'Research example',enabledTools:['web_search']};
  let first;
  const result=await runAgent({getState:async()=>state,event:async(kind,_text,meta)=>{if(kind==='activity')activities.push(meta);},tool:()=>assert.fail('Native search must never execute locally'),startComputer:()=>assert.fail('No desktop'),action:()=>assert.fail('No computer'),modelRequest:async(messages,current,callbacks)=>{
    first=await model({messages,tools:availableTools(current),system:'Research',...callbacks});return first;
  }});
  assert.match(result,/https:\/\/example.com\/source/);assert.doesNotMatch(result,/cite|opaque-evidence/);
  assert.equal(first.content.some(c=>c.type==='tool_use'),false);
  assert.ok(activities.some(a=>a.tool==='web_search'&&a.state==='started'));
  const native=requests[0].tools.find(t=>t.type===(provider==='openai'?'web_search':'web_search_20250305'));
  assert.ok(native);assert.equal(requests[0].tools.some(t=>t.type==='function'&&t.name==='web_search'),false);
  if(provider==='openai'){assert.equal(requests[0].max_tool_calls,5);assert.equal(requests[0].store,false);}else assert.equal(native.max_uses,5);
  await model({messages:[{role:'user',content:[{type:'text',text:'Research'}]},{role:'assistant',content:first.content,modelMessages:first.modelMessages},{role:'user',content:[{type:'text',text:'Continue'}]}],tools:availableTools(state),system:'Research'});
  assert.match(JSON.stringify(provider==='openai'?requests[1].input:requests[1].messages),provider==='openai'?/web_search_call/:/opaque-evidence/);
});
