import test from 'node:test';
import assert from 'node:assert/strict';
import {availableTools} from '../src/agent/tools.ts';
import {buildSystemPrompt} from '../src/agent/prompt.ts';
import {CORE_TOOL_IDS,effectiveToolPolicy,assertToolAllowed} from '../shared/contracts/tool-capability.ts';
import {MODEL_PROVIDERS,DEFAULT_MODELS} from '../shared/contracts/model-settings.ts';
import {fixtureCatalog,fixtureReport} from './helpers/model-catalog.ts';
import {catalogueFromEvidence,qualifiedSelection,assertQualifiedTask,selectableCatalog} from '../src/providers/catalog.ts';
import {createModelClient} from '../src/providers/model.ts';
import {ModelRequestError} from '../src/providers/model-failure.ts';
import {SEARCH_TOOL,COMPUTER_TOOL,CODING_TOOL} from '../shared/contracts/shared-tools.ts';
import {searchInput,webSearch} from '../src/web/search.ts';
import {record} from '../shared/contracts/validation.ts';
import {checkStrictSchema} from './helpers/openai-schema.ts';
import {recoveryModelConfiguration} from '../src/recovery/service.ts';
const selections=MODEL_PROVIDERS.map(provider=>({provider,model:DEFAULT_MODELS[provider]}));
const catalog=fixtureCatalog(...selections);
test('every provider gets identical shared tools, preserving grants and enforcing revocation',()=>{
  let expected:unknown;
  for(const selection of selections){
    const modelConfiguration=qualifiedSelection(selection,catalog);
    const task={modelConfiguration,toolPolicy:{version:1,catalogVersion:1,botRevision:1,enabledTools:[...CORE_TOOL_IDS]}};
    const bot={enabledTools:[...CORE_TOOL_IDS],toolPolicyVersion:1,toolPolicyRevision:1};
    assert.deepEqual(effectiveToolPolicy(task,bot),[...CORE_TOOL_IDS].sort());
    const tools=availableTools({task:{id:'fixture',modelConfiguration},enabledTools:[...CORE_TOOL_IDS],desktop:{status:'ready',stopped:false}});
    if(expected)assert.deepEqual(tools,expected);else expected=tools;
    for(const name of ['computer','web_search','coding_agent'])assert.equal(tools.find(t=>t.name===name)?.type,undefined);
    assert.deepEqual(recoveryModelConfiguration(modelConfiguration),modelConfiguration);
    assert.match(buildSystemPrompt({task:{id:'fixture',modelConfiguration}}),/shared coding runner/);
    assert.throws(()=>assertToolAllowed(task,{...bot,enabledTools:bot.enabledTools.filter(t=>t!=='computer')},'computer'),/access changed/);
  }
});
for(const selection of selections)test(`${selection.provider} serializes shared functions without provider-native tools`,async()=>{
  let body:Record<string,unknown>={};
  const client=createModelClient({selection:qualifiedSelection(selection,catalog),env:{MODEL_PROVIDER:'anthropic',ANTHROPIC_API_KEY:'fixture',OPENROUTER_API_KEY:'fixture',GEMINI_API_KEY:'fixture',OPENAI_IDENTITY_PROVIDER_ID:'idp',OPENAI_SERVICE_ACCOUNT_ID:'svc',OPENAI_IDENTITY_TOKEN_FILE:'/fixture'},credentials:{getHeaders:async()=>({Authorization:'fixture'}),invalidate(){}},fetch:async(_url,init)=>{body=record(JSON.parse(String(init?.body)));return new Response('{}',{status:429});}});
  await assert.rejects(client({system:'fixture',messages:[{role:'user',content:[{type:'text',text:'fixture'}]}],tools:[SEARCH_TOOL,COMPUTER_TOOL,CODING_TOOL]}),ModelRequestError);
  assert.doesNotMatch(JSON.stringify(body),/computer_2025|web_search_preview|web_search_202/);
  if(selection.provider==='gemini'){
    assert.ok(Array.isArray(body.tools));assert.equal(record(body.tools[0]).functionDeclarations instanceof Array,true);
  }else{
    assert.ok(Array.isArray(body.tools));assert.equal(body.tools.length,3);
    if(selection.provider!=='anthropic')for(const tool of body.tools){assert.equal(record(tool).type,'function');checkStrictSchema(record(tool).parameters,String(record(tool).name));}
  }
  if(selection.provider==='openrouter')assert.deepEqual(body.provider,{allow_fallbacks:false,require_parameters:false,only:['openai']});
});
test('catalogue rejects missing parity evidence and ambiguous routes; expiration only affects new selection',()=>{
  const selected=selections.find(s=>s.provider==='openrouter')!,report=fixtureReport(selected);
  for(const edited of [{...report,cases:report.cases.slice(1)},{...report,upstream:undefined},{...report,checkedAt:'2999-01-01T00:00:00Z'},{...report,cases:report.cases.map(c=>({...c,kind:'fixture'}))},{...report,cases:report.cases.map(c=>({...c,passed:false}))}])assert.throws(()=>catalogueFromEvidence({version:1,reports:[edited]}));
  assert.throws(()=>catalogueFromEvidence({version:1,reports:[report,report]}),/Duplicate/);
  assert.throws(()=>qualifiedSelection(selected,{mode:'legacy',models:[]}),/requires/);
  assert.throws(()=>qualifiedSelection(selected,{mode:'shared-v1',models:[]}),/qualified/);
  const original=qualifiedSelection(selected,catalog);
  const expired=catalogueFromEvidence({version:1,reports:[{...report,checkedAt:new Date(Date.now()-31*86400000).toISOString()}]});
  assert.deepEqual(selectableCatalog(expired).models,[]);assert.throws(()=>qualifiedSelection(selected,expired),/qualified/);
  assert.doesNotThrow(()=>assertQualifiedTask(original));
  assert.throws(()=>assertQualifiedTask({...original,provider:'gemini'}),/route/);
});
test('Brave search validates requests, normalizes sources, isolates secrets and never retries',async()=>{
  for(const value of [{query:'x\n'},{query:'x',count:9},{query:'x',key:'secret'},{}])assert.throws(()=>searchInput(value));
  let calls=0;
  const result=await webSearch({query:'public info',count:3},{env:{BRAVE_SEARCH_API_KEY:'search-secret',GEMINI_API_KEY:'model-secret'},fetch:async(url,init)=>{
    calls++;const link=new URL(String(url));assert.equal(link.origin,'https://api.search.brave.com');assert.equal(link.searchParams.get('q'),'public info');
    assert.equal(new Headers(init?.headers).get('X-Subscription-Token'),'search-secret');assert.equal(init?.redirect,'error');
    return Response.json({web:{results:[{title:'Source',description:'Relevant text',url:'https://example.org/article'},{title:'Bad',description:'x',url:'javascript:alert(1)'},{title:'Private',description:'x',url:'https://user:password@example.org'}]},metadata:{secret:'search-secret'}});
  }});
  assert.equal(calls,1);assert.equal(result.results.length,1);assert.equal(result.results[0].url,'https://example.org/article');assert.doesNotMatch(JSON.stringify(result),/secret|password/);
  await assert.rejects(webSearch({query:'public'},{env:{},fetch:async()=>assert.fail('must not request')}),/BRAVE_SEARCH_API_KEY/);
  for(const fail of ['http','network']){
    calls=0;await assert.rejects(webSearch({query:'public'},{env:{BRAVE_SEARCH_API_KEY:'secret'},fetch:async()=>{calls++;if(fail==='network')throw new Error('secret');return new Response('secret',{status:429});}}),e=>{assert.ok(e instanceof Error);assert.doesNotMatch(e.message,/secret/);return true;});assert.equal(calls,1);
  }
});
