import {fixtureCatalog} from './helpers/model-catalog.ts';
import {qualifiedSelection} from '../src/providers/catalog.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {testStore,testTenancy} from './helpers/model-database.ts';
import {relay} from '../src/worker-relay.ts';
import {executeBotTask} from '../src/task-worker.ts';
import {normalizeModelSelection} from '../shared/contracts/model-settings.ts';
import {providerEnvironment, taskModel} from '../src/providers/configuration.ts';
import {validateModelAuthConfig} from '../src/providers/credentials.ts';
import {codingModelGateway} from '../src/coding/model-gateway.ts';
import {createModelClient} from '../src/providers/model.ts';
import {createApp} from '../src/server.ts';
import {listen} from '../src/hosted.ts';

const openai = {provider:'openai' as const, model:'gpt-6.1-sol'};
const anthropic = {provider:'anthropic' as const, model:'claude-sonnet-4-6'};
const config = {port:0, seconds:600, publicUrl:'https://example.test', bridgeSecret:'b'.repeat(40), agentConfigured:true};
const deps = {dispatch:async()=> 'fixture', terminate:async()=>{}};

test('bot overrides and hub defaults are resolved only at task creation, including handoffs and replays', async t=>{
  const store=await testStore(t); store.defaultModel=anthropic;
  const original=await store.createTask('scout','Before edits',{requestId:'same'});
  await store.updateModelSettings({selection:openai,expectedRevision:0});
  const inherited=await store.createTask('scout','Use workspace');
  await store.updateBotProfile('scout',{name:'Scout',modelSelection:anthropic});
  const override=await store.createTask('scout','Use override');
  const handoff=await store.createTask('maker','Recipient default',{parentId:override.id});
  assert.deepEqual(taskModel(original),{...anthropic,protocolVersion:1});
  assert.deepEqual(taskModel(inherited),{...openai,protocolVersion:1});
  assert.deepEqual(taskModel(override),{...anthropic,protocolVersion:1});
  assert.deepEqual(taskModel(handoff),{...openai,protocolVersion:1});
  assert.deepEqual(taskModel(await store.createTask('scout','Before edits',{requestId:'same'})),taskModel(original));
  await store.updateBotProfile('scout',{name:'Scout',modelSelection:null});
  assert.deepEqual(taskModel(await store.createTask('scout','Inherit again')),{...openai,protocolVersion:1});
  await assert.rejects(store.saveTask({...original,modelConfiguration:{...openai,protocolVersion:1}}),/immutable/);
  await assert.rejects(store.saveTask({...original,modelConfiguration:undefined}),/immutable/);
  await assert.rejects(store.updateModelSettings({selection:anthropic,expectedRevision:0}),/changed/);
  assert.deepEqual((await store.modelSettings()).effective,openai);
});

for(const activeModel of [openai,{provider:'openrouter',model:'openai/gpt-5.2'} as const])
test(`${activeModel.provider}: active and recovered tasks keep their snapshot after bot and workspace changes`,async t=>{
  const store=await testStore(t); store.defaultModel=activeModel; if(activeModel.provider==='openrouter') store.modelCatalog=fixtureCatalog(activeModel,anthropic);
  const app=await createApp({...config,password:'test-password-long'},deps,store); t.after(()=>app.close());
  const lab=app.lab,base=`http://127.0.0.1:${await listen(app.server,0)}`;
  const task=await lab.submit('scout','Make a file'); await lab.pump('scout');
  const run=async(stepTurn:number)=>executeBotTask({taskId:task.id,attemptId:(await store.task(task.id)).attemptId!,durable:true,stepTurn,
    request:(op,input)=>relay(`tasks/${task.id}`,op,input,undefined,{env:{RELAY_URL:base,BRIDGE_SECRET:config.bridgeSecret}}),
    modelRequest:async(_messages,state)=>{
      assert.deepEqual(taskModel(state.task!),qualifiedSelection(activeModel,store.modelCatalog));
      assert.equal(state.codingAgent,activeModel.provider==='openai'?'codex':'builtin');
      return stepTurn===0 ? {content:[{type:'tool_use',id:'save',name:'save_artifact',input:{name:'a.txt',content:'saved'}}],stop_reason:'tool_use'} : {content:[{type:'text',text:'Done'}],stop_reason:'end_turn'};
    },
  });
  await run(0);
  await lab.updateBotProfile('scout',{name:'Scout',modelSelection:anthropic});
  await store.updateModelSettings({selection:anthropic,expectedRevision:0});
  assert.equal((await store.task(task.id)).status,'running');
  await store.recover();
  const saved=await store.task(task.id);
  await lab.resumeTask(task.id,{revision:saved.recovery!.revision}); await lab.pump('scout');
  await run(1);
  assert.equal((await store.task(task.id)).status,'completed');
  assert.equal((await store.artifacts()).length,1);
  assert.deepEqual(taskModel(await lab.submit('scout','Next task')),qualifiedSelection(anthropic,store.modelCatalog));
});

test('hub defaults persist across scoped stores and cannot cross tenant boundaries',async t=>{
  const {A,B,a,b,tenancy}=await testTenancy(t);
  await A.updateModelSettings({selection:openai,expectedRevision:0});
  await B.updateModelSettings({selection:anthropic,expectedRevision:0});
  assert.deepEqual((await A.modelSettings()).effective,openai);
  assert.deepEqual((await B.modelSettings()).effective,anthropic);
  assert.equal((await A.query('SELECT * FROM workspace_model_settings')).length,1);
  const bot=(await A.bots())[0];
  await A.updateBotProfile(bot.id,{...bot,modelSelection:anthropic});
  await assert.rejects(B.updateBotProfile(bot.id,{name:'Intruder',modelSelection:openai}),/not found/);
  const task=await A.createTask(bot.id,'Isolated',{authorization:a});
  await assert.rejects(B.task(task.id),/not found/);
  await assert.rejects(A.createTask(bot.id,'Wrong scope',{authorization:b}),/workspace/);
  await A.close();
  assert.deepEqual((await tenancy.scopedStore(a.workspaceId).modelSettings()).effective,openai);
});

test('provider-specific authentication and coding use the selected model without mutating global configuration',async()=>{
  const env={MODEL_PROVIDER:'anthropic',MODEL_AUTH_MODE:'api-key',ANTHROPIC_API_KEY:'fake',OPENAI_IDENTITY_PROVIDER_ID:'idp',OPENAI_SERVICE_ACCOUNT_ID:'svc',OPENAI_IDENTITY_TOKEN_FILE:'/fixture'};
  assert.equal(validateModelAuthConfig(providerEnvironment('openai',env)).mode,'workload-identity');
  assert.equal(validateModelAuthConfig(providerEnvironment('anthropic',env)).mode,'api-key');
  assert.equal(env.MODEL_PROVIDER,'anthropic');
  const calls: {url:string;body:Record<string,unknown>}[]=[];
  const gateway=codingModelGateway({agent:'codex',selection:openai,env,authorize:async()=>{},credentials:{getHeaders:async()=>({Authorization:'Bearer fake'}),invalidate(){}},fetch:async(url,init)=>{calls.push({url:String(url),body:JSON.parse(String(init?.body))});return new Response('ok');}});
  await gateway.request({id:1,path:'/v1/responses',body:JSON.stringify({model:'guest-choice',input:'Hello'})});
  assert.equal(calls[0].body.model,openai.model);
  assert.equal(calls[0].url,'https://api.openai.com/v1/responses');
  assert.throws(()=>codingModelGateway({agent:'claude_code',selection:openai,env,authorize:async()=>{}}),/match/);
});

test('concurrent provider clients send each selection to its own fixed origin with the selected model',async()=>{
  const env={MODEL_PROVIDER:'anthropic',MODEL_AUTH_MODE:'api-key',ANTHROPIC_API_KEY:'fake',OPENAI_IDENTITY_PROVIDER_ID:'idp',OPENAI_SERVICE_ACCOUNT_ID:'svc',OPENAI_IDENTITY_TOKEN_FILE:'/fixture'};
  const seen: {url:string;model:unknown}[]=[];
  const credentials={getHeaders:async()=>({Authorization:'Bearer fake'}),invalidate(){}};
  const request={messages:[{role:'user' as const,content:[{type:'text' as const,text:'Hello'}]}],tools:[],system:'Help'};
  const clients=[openai,anthropic].map(selection=>createModelClient({env,selection,credentials,fetch:async(url,init)=>{
    seen.push({url:new URL(String(url)).origin+new URL(String(url)).pathname,model:JSON.parse(String(init?.body)).model});
    // Transport failure is intentional: verify routing without any remote provider or effect.
    return new Response('{}',{status:429});
  }}));
  const results=await Promise.allSettled(clients.map(client=>client(request)));
  assert(results.every(result=>result.status==='rejected'));
  assert.deepEqual(seen.sort((a,b)=>a.url.localeCompare(b.url)),[
    {url:'https://api.anthropic.com/v1/messages',model:anthropic.model},
    {url:'https://api.openai.com/v1/responses',model:openai.model},
  ]);
});

test('HTTP model settings require authentication, same-origin writes and fresh revisions',async t=>{
  const store=await testStore(t),appUrl='https://bots.example';
  const app=await createApp({...config,appUrl,password:'test-password-long'},deps,store); t.after(()=>app.close());
  const base=`http://127.0.0.1:${await listen(app.server,0)}`;
  const post=(path:string,value:unknown,headers:Record<string,string>={})=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(value)});
  assert.equal((await fetch(base+'/api/model-settings')).status,401);
  const login=await post('/login',{password:'test-password-long'},{Origin:appUrl});
  const Cookie=login.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await post('/api/model-settings',{selection:openai,expectedRevision:0},{Cookie,Origin:'https://wrong.example'})).status,403);
  assert.equal((await post('/api/model-settings',{selection:openai,expectedRevision:0},{Cookie,Origin:appUrl})).status,200);
  assert.equal((await post('/api/model-settings',{selection:anthropic,expectedRevision:0},{Cookie,Origin:appUrl})).status,409);
  const data=await (await fetch(base+'/api/model-settings',{headers:{Cookie}})).json();
  assert.deepEqual(data.effective,openai);
  assert.deepEqual(Object.keys(data).sort(),['effective','revision','selection']);
});

test('model selections reject unknown providers, URLs, secrets and malformed input',()=>{
  for(const value of [null,{}, {provider:'other',model:'x'}, {...openai,apiKey:'secret'}, {...openai,model:'https://evil.example'}, {...openai,model:'x\n'}, {...openai,model:'x'.repeat(121)}]) assert.throws(()=>normalizeModelSelection(value));
});

test('existing routine tasks keep the approved model while future scheduled runs require review',async t=>{
  const store=await testStore(t); store.defaultModel=openai;
  const {RoutineService}=await import('../src/routines/service.ts');
  const service=new RoutineService(store);
  const trusted=await service.trusted('scout');
  const task=await store.createTask('scout','Routine task');
  const scheduled={...task,routine:{kind:'manual',configVersion:trusted.configVersion}};
  await store.saveTask(scheduled);
  await store.updateModelSettings({selection:anthropic,expectedRevision:0});
  await service.authorizeTask(scheduled);
  assert.notEqual((await service.trusted('scout')).configVersion,trusted.configVersion);
  await store.updateBotProfile('scout',{name:'Scout',instructions:'New instructions'});
  await assert.rejects(service.authorizeTask(scheduled),/configuration changed/);
});

test('legacy tasks are pinned from recovery or deployment defaults, never a new workspace override',async t=>{
  const store=await testStore(t);store.defaultModel=anthropic;
  const old=await store.createTask('scout','Legacy');
  await store.query("UPDATE tasks SET json=json - 'modelConfiguration' WHERE id=$1",[old.id]);
  await store.updateModelSettings({selection:openai,expectedRevision:0});
  const recovered=await store.createTask('maker','Recovered');
  const {initialRecovery}=await import('../src/recovery/service.ts');
  await store.query("UPDATE tasks SET json=(json - 'modelConfiguration') || $2::jsonb WHERE id=$1",[recovered.id,{recovery:initialRecovery({...openai,protocolVersion:1})}]);
  const {Lab}=await import('../src/lab.ts');
  const lab=await Lab.open(store,config,deps);t.after(()=>lab.close());
  assert.deepEqual(taskModel(await store.task(old.id)),{...anthropic,protocolVersion:1});
  assert.deepEqual(taskModel(await store.task(recovered.id)),{...openai,protocolVersion:1});
});

test('v10 tenant upgrade explicitly adds isolated settings and preserves bot data',async t=>{
  const fixture=await testTenancy(t);
  const {A,tenancy,admin,schema,role,adminUrl,a}=fixture;
  const bot=(await A.bots())[0];
  await A.updateBotProfile(bot.id,{name:'Keep me',modelSelection:openai});
  await tenancy.close();
  await admin.query(`DROP TABLE ${schema}.notification_presence,${schema}.notification_outbox,${schema}.notification_installations,${schema}.workspace_model_settings; UPDATE ${schema}.tenant_schema SET version=10`);
  const {migrateTenancy}=await import('../src/tenancy/schema.ts');
  await migrateTenancy(adminUrl,{schema,runtimeRole:role});
  await migrateTenancy(adminUrl,{schema,runtimeRole:role});
  assert.equal((await admin.query(`SELECT version FROM ${schema}.tenant_schema`)).rows[0].version,20);
  assert.equal((await admin.query(`SELECT json->>'name' AS name FROM ${schema}.bots WHERE id=$1 AND workspace_id=$2`,[bot.id,a.workspaceId])).rows[0].name,'Keep me');
  const security=(await admin.query('SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass',[`${schema}.workspace_model_settings`])).rows[0];
  assert.deepEqual(security,{relrowsecurity:true,relforcerowsecurity:true});
});

test('deleted task tombstones survive model migration and workspace restart',async t=>{
  const store=await testStore(t);
  const {Lab}=await import('../src/lab.ts');
  const lab=await Lab.open(store,config,deps);
  const bot=await store.createBot({name:'Disposable'},'delete-model-test');
  const task=await store.createTask(bot.id,'Old task');
  await lab.deleteBot(bot.id);
  const tombstone=await store.task(task.id);
  assert.ok(tombstone.deletedAt);
  assert.equal(tombstone.modelConfiguration,undefined);
  await lab.close();
  const successor=await Lab.open(store,config,deps);t.after(()=>successor.close());
  assert.deepEqual(await store.task(task.id),tombstone);
});

test('cold startup migrates legacy queued models without dispatching work',async t=>{
  const store=await testStore(t);store.defaultModel=openai;
  const settings={...config,password:'handoff-model-fixture',managedReadiness:true};
  let app=await createApp(settings,deps,store);t.after(()=>app.close());
  const task=await store.createTask('scout','Legacy queued task');
  await store.query("UPDATE tasks SET json=json - 'modelConfiguration' WHERE id=$1",[task.id]);
  await app.close();
  app=await createApp(settings,deps,store);
  const restored=await store.task(task.id);
  assert.equal(restored.status,'queued');
  assert.deepEqual(taskModel(restored),{...openai,protocolVersion:1});
  assert.equal(restored.legacyModelConfiguration,true);
});

test('legacy routine task fingerprints remain valid without blessing changed instructions or connectors',async t=>{
  const store=await testStore(t);store.defaultModel=openai;
  const {RoutineService}=await import('../src/routines/service.ts');
  const {recoveryHash}=await import('../src/recovery/service.ts');
  let connectors=['original'];
  const service=new RoutineService(store,{context:async()=>({configuration:{connectors}})});
  const bot=await store.bot('scout');
  const legacyVersion=recoveryHash({instructions:bot.instructions||'',enabledTools:bot.enabledTools,provider:null,model:null,connectors});
  const task=await store.createTask('scout','Queued routine');
  await store.query("UPDATE tasks SET json=(json - 'modelConfiguration') || $2::jsonb WHERE id=$1",[task.id,{routine:{kind:'manual',configVersion:legacyVersion}}]);
  await store.migrateTaskModels();
  const migrated=await store.task(task.id);
  await store.updateModelSettings({selection:anthropic,expectedRevision:0});
  await service.authorizeTask(migrated);
  const ordinary=await store.createTask('scout','New routine');
  await assert.rejects(service.authorizeTask({...ordinary,routine:{kind:'manual',configVersion:legacyVersion}}),/configuration changed/);
  connectors=['changed'];await assert.rejects(service.authorizeTask(migrated),/configuration changed/);
  connectors=['original'];await store.updateBotProfile('scout',{name:'Scout',instructions:'Changed'});
  await assert.rejects(service.authorizeTask(migrated),/configuration changed/);
});

test('workspace state exposes inherited and overridden models and keeps active task identities distinct',async t=>{
  const store=await testStore(t);store.defaultModel=openai;
  const {Lab}=await import('../src/lab.ts');
  const lab=await Lab.open(store,config,deps);t.after(()=>lab.close());
  const active=await store.createTask('scout','Running on OpenAI');
  await store.saveTask({...active,status:'running'});
  await store.updateModelSettings({selection:anthropic,expectedRevision:0});
  await store.updateBotProfile('maker',{name:'Maker',modelSelection:openai});
  const state=await lab.state();
  const scout=state.bots.find(bot=>bot.id==='scout')!;
  assert.deepEqual(scout.effectiveModel,anthropic);
  assert.deepEqual(state.bots.find(bot=>bot.id==='maker')!.effectiveModel,openai);
  const {botModelDisplay}=await import('../web/lib/bot-model.ts');
  const display=botModelDisplay(scout);
  assert.deepEqual(display.configured,anthropic);
  assert.deepEqual(display.running,openai);
  assert.equal(display.differs,true);
  assert.equal(display.inherited,true);
  assert.equal(botModelDisplay({...scout,tasks:scout.tasks.map(task=>({...task,status:'queued'}))}).running,null);
});

test('OpenRouter hub defaults, bot overrides and active inspector models stay isolated and immutable',async t=>{
  const router={provider:'openrouter',model:'openai/gpt-5.2'} as const;
  const alternative={provider:'openrouter',model:'anthropic/claude-sonnet-4.6'} as const;
  const {A,B,a}=await testTenancy(t); A.modelCatalog=fixtureCatalog(router,alternative,anthropic);
  const bot=(await A.bots())[0],teammate=(await A.bots())[1];
  const otherDefault=(await B.modelSettings()).effective;
  await A.updateModelSettings({selection:router,expectedRevision:0});
  const original=await A.createTask(bot.id,'Inherited router',{requestId:'router-original',authorization:a});
  await A.saveTask({...original,status:'running'});
  await A.updateBotProfile(bot.id,{name:bot.name,modelSelection:alternative});
  const overridden=await A.createTask(bot.id,'Bot router override',{authorization:a});
  await A.updateModelSettings({selection:anthropic,expectedRevision:1});
  assert.deepEqual(taskModel(await A.task(original.id)),qualifiedSelection(router,A.modelCatalog));
  assert.deepEqual(taskModel(overridden),qualifiedSelection(alternative,A.modelCatalog));
  assert.deepEqual(taskModel(await A.createTask(bot.id,'Inherited router',{requestId:'router-original',authorization:a})),taskModel(original));
  assert.deepEqual(taskModel(await A.createTask(teammate.id,'Recipient default',{parentId:overridden.id,authorization:a})),qualifiedSelection(anthropic,A.modelCatalog));
  await A.updateBotProfile(bot.id,{name:bot.name,modelSelection:null});
  assert.deepEqual(taskModel(await A.createTask(bot.id,'Cleared override',{authorization:a})),qualifiedSelection(anthropic,A.modelCatalog));
  await assert.rejects(A.saveTask({...original,modelConfiguration:{...alternative,protocolVersion:1}}),/immutable/);
  assert.deepEqual((await B.modelSettings()).effective,otherDefault);
  const {botModelDisplay}=await import('../web/lib/bot-model.ts');
  const display=botModelDisplay({effectiveModel:anthropic,modelSelection:null,tasks:[{...original,recovery:undefined,status:'running',modelConfiguration:{...router,protocolVersion:1}}]});
  assert.deepEqual(display.running,router);assert.deepEqual(display.configured,anthropic);assert.equal(display.differs,true);
});
