import test from 'node:test';
import assert from 'node:assert/strict';
import {MODEL_INTENSITIES} from '../shared/contracts/model-options.ts';
import {DEFAULT_MODELS,MODEL_PROVIDERS,normalizeModelSelection,type ModelSelection} from '../shared/contracts/model-settings.ts';
import {modelChoices} from '../shared/contracts/model-choices.ts';
import {parseModelCatalog} from '../shared/contracts/model-catalog.ts';
import {createModelClient} from '../src/providers/model.ts';
import {ModelRequestError} from '../src/providers/model-failure.ts';
import {record} from '../shared/contracts/validation.ts';
import {fixtureCatalog} from './helpers/model-catalog.ts';
import {qualifiedSelection} from '../src/providers/catalog.ts';
import {taskModel} from '../src/providers/configuration.ts';
import {recoveryModelConfiguration,initialRecovery} from '../src/recovery/service.ts';
import {codingModelGateway} from '../src/coding/model-gateway.ts';
const env={MODEL_PROVIDER:'anthropic',ANTHROPIC_API_KEY:'fixture',GEMINI_API_KEY:'fixture',OPENROUTER_API_KEY:'fixture',OPENAI_IDENTITY_PROVIDER_ID:'idp',OPENAI_SERVICE_ACCOUNT_ID:'svc',OPENAI_IDENTITY_TOKEN_FILE:'/fixture'};
const credentials={getHeaders:async()=>({Authorization:'fixture'}),invalidate(){}};
test('the legacy picker uses only the discovered provider IDs and rejects unsupported intensity',()=>{
  for(const value of [{provider:'anthropic',model:'claude-haiku-4-5',intensity:'high'},{provider:'openai',model:'custom-unknown',intensity:'low'},{provider:'gemini',model:'gemini-3.8-flash',intensity:'max'},{provider:'openai',model:'gpt-6.1-sol',intensity:null}])assert.throws(()=>normalizeModelSelection(value),/intensity/);
  assert.deepEqual(normalizeModelSelection({provider:'openai',model:'old-model'}),{provider:'openai',model:'old-model'});
  const legacy={mode:'legacy' as const,models:[],directory:{provider:'anthropic' as const,ids:['claude-haiku-4-5','claude-future']}};
  assert.deepEqual(modelChoices('openai',legacy),[]);
  assert.deepEqual(modelChoices('anthropic',legacy).map(m=>m.model),legacy.directory.ids);
  assert.equal(modelChoices('anthropic',legacy).find(m=>m.model==='claude-haiku-4-5')?.selections.length,1);
});
for(const provider of MODEL_PROVIDERS)for(const intensity of MODEL_INTENSITIES)test(`${provider} sends exact ${intensity} intensity to its provider transport`,async()=>{
  const selection:ModelSelection={provider,model:DEFAULT_MODELS[provider],intensity};
  let body:Record<string,unknown>|undefined;
  const client=createModelClient({selection,env,credentials,fetch:async(_url,init)=>{body=record(JSON.parse(String(init?.body)));return new Response('{}',{status:429});}});
  await assert.rejects(client({system:'Test',messages:[{role:'user',content:[{type:'text',text:'Hello'}]}],tools:[]}),ModelRequestError);
  assert.ok(body);
  if(provider==='gemini')assert.equal(record(record(body.generationConfig).thinkingConfig).thinkingLevel,intensity);
  else if(provider==='anthropic'){assert.equal(record(body.output_config).effort,intensity);assert.deepEqual(body.thinking,{type:'adaptive'});}
  else assert.equal(record(body.reasoning).effort,intensity);
});
test('qualification and recovery bind the exact intensity without promoting other variants',()=>{
  const selection:ModelSelection={provider:'openrouter',model:'openai/gpt-5.2'};
  const catalog=fixtureCatalog(selection,{...selection,intensity:'high'});
  assert.equal(parseModelCatalog(catalog).models.length,2);
  assert.throws(()=>qualifiedSelection({...selection,intensity:'low'},catalog),/not qualified/);
  const config=qualifiedSelection({...selection,intensity:'high'},catalog);
  assert.deepEqual(taskModel({modelConfiguration:config}),config);
  assert.deepEqual(recoveryModelConfiguration(config),config);
  assert.deepEqual(taskModel({recovery:initialRecovery(config)}),config);
  assert.notEqual(config.executionProfile?.qualificationId,qualifiedSelection(selection,catalog).executionProfile?.qualificationId);
  const choice=modelChoices('openrouter',catalog)[0];assert.deepEqual(choice.selections,[selection,{...selection,intensity:'high'}]);
});
test('legacy coding gateway overrides guest effort with the saved task intensity',async()=>{
  for(const agent of ['codex','claude_code'] as const){
    const provider=agent==='codex'?'openai':'anthropic';
    const selection:ModelSelection={provider,model:DEFAULT_MODELS[provider],intensity:'low'};
    let sent:Record<string,unknown>={};
    const gateway=codingModelGateway({agent,selection,authorize:async()=>{},credentials,env:{...env,MODEL_PROVIDER:provider,MODEL_AUTH_MODE:'workload-identity',ANTHROPIC_FEDERATION_RULE_ID:'rule',ANTHROPIC_ORGANIZATION_ID:'org',ANTHROPIC_SERVICE_ACCOUNT_ID:'svc',ANTHROPIC_IDENTITY_TOKEN_FILE:'/fixture'},fetch:async(_url,init)=>{sent=record(JSON.parse(String(init?.body)));return new Response('{}');}});
    await gateway.request({id:1,path:provider==='openai'?'/v1/responses':'/v1/messages',body:JSON.stringify(provider==='openai'?{reasoning:{effort:'high'}}:{output_config:{effort:'high'},thinking:{type:'disabled'}})});
    assert.equal(record(provider==='openai'?sent.reasoning:sent.output_config).effort,'low');
  }
});

test('legacy coding intensity does not add generation parameters to context compaction',async()=>{
  let sent:unknown;
  const gateway=codingModelGateway({agent:'codex',selection:{provider:'openai',model:'gpt-6.1-sol',intensity:'high'},authorize:async()=>{},credentials,env:{...env,MODEL_PROVIDER:'openai',MODEL_AUTH_MODE:'workload-identity'},fetch:async(url,init)=>{
    assert.equal(String(url),'https://api.openai.com/v1/responses/compact');
    sent=JSON.parse(String(init?.body));
    return new Response('{}');
  }});
  await gateway.request({id:1,path:'/v1/responses/compact',body:JSON.stringify({model:'guest-model',input:[],instructions:'Keep the task context'})});
  assert.deepEqual(sent,{model:'gpt-6.1-sol',input:[],instructions:'Keep the task context'});
});
