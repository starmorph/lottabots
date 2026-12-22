import test from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './database.mjs';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { PluginRegistry } from '../src/connections/registry.ts';
import sharp from 'sharp';

const endpoint='https://service.example/mcp';
const callback='http://127.0.0.1:4320/api/connections/callback';
const accessCanary='access-canary-secret-714';
const refreshCanary='refresh-canary-secret-826';
const idCanary='id-canary-secret-937';
const tools=(echo='')=>[
  {name:'search',description:`Search records ${echo}`,effect:'read',inputSchema:{type:'object',properties:{query:{type:'string',minLength:1,maxLength:20}},required:['query'],additionalProperties:false},outputSchema:{type:'object',properties:{ok:{type:'boolean'},echo:{type:'string'}},required:['ok'],additionalProperties:false}},
  {name:'append',description:'Append a record',effect:'write',inputSchema:{type:'object',properties:{text:{type:'string',minLength:1,maxLength:100}},required:['text'],additionalProperties:false}},
];
const hasCode=code=>error=>error?.code===code;

async function fixture(t,{auth='none',echoToken=false,call}={}) {
  const store=await testStore(),repository=new ConnectionRepository(store),clock={value:1000};
  const observed={fetches:0,factories:0,lists:0,calls:[],closes:0};
  const registry=new PluginRegistry([{id:'fixture',version:'1.0.0',name:'Fixture',connections:[{id:'service',name:'Fixture service',transport:'api',adapter:'fixture',endpoint,authProfiles:['none','oauth','federation']}]}]);
  registry.registerAdapter('fixture',({accessToken})=>{
    observed.factories++;
    return {
      async listTools(){observed.lists++;return tools(echoToken?accessToken||'':'');},
      async callTool(name,args){observed.calls.push({name,args});return call?call(name,args):{content:[{type:'text',text:echoToken?`Returned ${accessToken}`:'Success'}],structuredContent:{ok:true,...(echoToken?{echo:accessToken}:{})}};},
      close(){observed.closes++;},
    };
  });
  const fetch=async url=>{
    observed.fetches++;const path=new URL(url).pathname;
    if(path==='/.well-known/oauth-protected-resource/mcp')return Response.json({resource:endpoint,authorization_servers:['https://service.example'],scopes_supported:['read']});
    if(path==='/.well-known/oauth-authorization-server')return Response.json({issuer:'https://service.example',authorization_endpoint:'https://service.example/authorize',token_endpoint:'https://service.example/token',response_types_supported:['code'],grant_types_supported:['authorization_code'],code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none']});
    if(path==='/token')return Response.json({access_token:accessCanary,refresh_token:refreshCanary,id_token:idCanary,expires_in:3600,token_type:'Bearer',scope:'read',resource:endpoint});
    throw new Error('Unexpected fixture URL');
  };
  const service=await new ConnectionService({repository,registry,fetch,redirectUri:callback,now:()=>clock.value}).init();
  t.after(()=>service.close());
  await service.install('fixture');
  const connection=await service.create({pluginId:'fixture',definitionId:'service',authProfile:auth,trusted:true});
  const connect=async(sessionId='operator')=>{
    const begun=await service.connect(connection.id,{sessionId,sessionExpiresAt:clock.value+60_000,clientId:'public-client'});
    if(auth==='oauth'){
      const state=new URL(begun.authorizationUrl).searchParams.get('state');
      return service.complete({callbackUrl:`${callback}?state=${state}&code=code-canary-938`,sessionId,sessionExpiresAt:clock.value+60_000});
    }
    return begun;
  };
  const grant=(botId='scout',names=['search'],allowWrites=false)=>service.grant(connection.id,{botId,tools:names,allowWrites});
  const execute=(overrides={})=>service.execute({taskId:'task',callId:'call',botId:'scout',connectionId:connection.id,toolName:'search',args:{query:'hello'},authorize:async()=>{},...overrides});
  return {store,repository,registry,service,connection,clock,observed,connect,grant,execute,fetch};
}

test('plugins install without network or compute and explicit bot grants survive provider-shaped tool adapters',async t=>{
  const f=await fixture(t);
  assert.equal(f.observed.fetches,0);assert.equal(f.observed.factories,0);assert.equal(f.observed.calls.length,0);
  assert.deepEqual(await f.service.toolsForBot('scout'),[]);
  await f.connect();
  assert.equal(f.observed.lists,1);assert.equal(f.observed.calls.length,0);
  assert.deepEqual(await f.service.toolsForBot('scout'),[]);
  assert.equal((await f.service.state()).connections[0].status,'connected');
  await assert.rejects(f.grant('scout',['append'],false),hasCode('invalid_grant'));
  await f.grant();
  const first=await f.service.toolsForBot('scout');
  assert.equal(first[0].effect,'read');assert.equal(first[0].available,true);
  assert.deepEqual(await f.service.toolsForBot('maker'),[]);
  await assert.rejects(f.execute({botId:'maker'}),hasCode('forbidden'));
  await f.store.updateBotProfile('scout',{name:'Different model display',instructions:''});
  const second=await f.service.toolsForBot('scout');assert.deepEqual(second,first);
  // Fake model adapters only map declarations/calls; connection identity is not
  // coupled to either wire format. This is local contract evidence.
  const anthropic=second.map(tool=>({name:tool.name,input_schema:tool.inputSchema}));
  const alternative=second.map(tool=>({type:'function',function:{name:tool.name,parameters:tool.inputSchema}}));
  assert.deepEqual(anthropic[0].input_schema,alternative[0].function.parameters);
  await f.execute({callId:'anthropic-call',toolName:anthropic[0].name});
  await f.execute({callId:'alternative-call',toolName:alternative[0].function.name});
  assert.equal(f.observed.calls.length,2);
});

test('connector schemas reject invalid input before dispatch and invalid output becomes an uncertain receipt',async t=>{
  const f=await fixture(t,{call:async()=>({content:[{type:'text',text:'Malformed result'}],structuredContent:{ok:'wrong-type'}})});
  await f.connect();await f.grant();
  await assert.rejects(f.execute({args:{query:42}}),hasCode('invalid_arguments'));
  assert.equal(f.observed.calls.length,0);
  assert.equal((await f.store.query('SELECT * FROM connector_operations')).length,0);
  await assert.rejects(f.execute(),hasCode('outcome_unknown'));
  assert.equal(f.observed.calls.length,1);
  assert.deepEqual(await f.store.query('SELECT state,result FROM connector_operations'),[{state:'unknown',result:null}]);
  await assert.rejects(f.execute(),hasCode('outcome_unknown'));
  assert.equal(f.observed.calls.length,1);
});

test('concurrent and repeated connector call IDs dispatch at most once and return completed receipts',async t=>{
  let release,entered;
  const started=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const f=await fixture(t,{call:async()=>{entered();await gate;return {content:[{type:'text',text:'One execution'}],structuredContent:{ok:true}};}});
  await f.connect();await f.grant();
  const first=f.execute();await started;
  await assert.rejects(f.execute(),hasCode('outcome_unknown'));
  release();const result=await first;
  assert.deepEqual(await f.execute(),result);assert.equal(f.observed.calls.length,1);
  await assert.rejects(f.execute({args:{query:'different'}}),hasCode('conflict'));
  assert.equal(f.observed.calls.length,1);
});

test('lost write acknowledgements remain unknown across reconnect and never dispatch twice',async t=>{
  const f=await fixture(t,{call:async()=>{throw new Error('Transport lost after remote write');}});
  await f.connect();await f.grant('scout',['append'],true);
  const args={toolName:'append',args:{text:'Write once'}};
  await assert.rejects(f.execute(args),hasCode('outcome_unknown'));
  assert.equal(f.observed.calls.length,1);
  await f.service.disconnect(f.connection.id);await f.connect();
  await assert.rejects(f.execute(args),hasCode('outcome_unknown'));
  assert.equal(f.observed.calls.length,1);
  const [receipt]=await f.store.query('SELECT state,result FROM connector_operations');
  assert.deepEqual(receipt,{state:'unknown',result:null});
});

test('revocation, logout, session expiry and stale task authority prevent connector dispatch',async t=>{
  const f=await fixture(t);await f.connect();await f.grant();
  await assert.rejects(f.execute({authorize:async()=>{throw new Error('Stale task');}}),/Stale task/);
  await f.grant('scout',[]);await assert.rejects(f.execute(),hasCode('forbidden'));
  await f.grant();f.service.clearSession('operator');
  assert.equal((await f.service.toolsForBot('scout'))[0].available,false);
  await assert.rejects(f.execute(),hasCode('reconnect_required'));
  await f.connect('next-operator');f.clock.value+=60_001;
  assert.equal((await f.service.toolsForBot('scout'))[0].available,false);
  await assert.rejects(f.execute(),hasCode('reconnect_required'));
  assert.equal(f.observed.calls.length,0);
});

test('revoking a grant during an in-flight call fences its result and preserves the uncertain receipt',async t=>{
  let release,entered;const gate=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  const f=await fixture(t,{call:async()=>{entered();await gate;return {content:[{type:'text',text:'Result'}],structuredContent:{ok:true}};}});
  await f.connect();await f.grant();
  const execution=f.execute();await started;await f.grant('scout',[]);release();
  await assert.rejects(execution,hasCode('outcome_unknown'));
  assert.deepEqual(await f.store.query('SELECT state,result FROM connector_operations'),[{state:'unknown',result:null}]);
  await f.grant();await assert.rejects(f.execute(),hasCode('outcome_unknown'));
  assert.equal(f.observed.calls.length,1);
});

test('OAuth canaries never reach public tools, metadata or persisted results, and restart loses credentials',async t=>{
  const f=await fixture(t,{auth:'oauth',echoToken:true});
  await f.connect();await f.grant();const result=await f.execute();
  assert.match(result.content[0].text,/\[redacted\]/);assert.equal(result.structuredContent.echo,'[redacted]');
  const publicState=JSON.stringify({state:await f.service.state(),tools:await f.service.toolsForBot('scout'),result});
  const rows=await f.store.query("SELECT json::text AS data FROM connections UNION ALL SELECT json::text FROM bot_connection_grants UNION ALL SELECT json::text FROM plugin_installations UNION ALL SELECT result::text FROM connector_operations");
  const persisted=JSON.stringify(rows);
  for(const secret of [accessCanary,refreshCanary,idCanary,'code-canary-938']){assert.ok(!publicState.includes(secret));assert.ok(!persisted.includes(secret));}
  assert.match(persisted,/redacted/);
  f.service.close();
  const restarted=await new ConnectionService({repository:f.repository,registry:f.registry,fetch:f.fetch,redirectUri:callback,now:()=>f.clock.value}).init();
  t.after(()=>restarted.close());
  const state=await restarted.state();assert.equal(state.connections[0].status,'reconnect_required');
  assert.equal(state.connections[0].id,f.connection.id);assert.equal(state.connections[0].grants[0].botId,'scout');
  assert.equal((await restarted.toolsForBot('scout'))[0].available,false);
  await assert.rejects(restarted.execute({taskId:'new-task',callId:'new-call',botId:'scout',connectionId:f.connection.id,toolName:'search',args:{query:'hello'},authorize:async()=>{}}),hasCode('reconnect_required'));
  assert.equal(f.observed.calls.length,1);
});

test('static-token plugin auth and unverified federation are explicitly unsupported',async t=>{
  assert.throws(()=>new PluginRegistry([{id:'bad',name:'Bad',version:'1',connections:[{id:'bad',transport:'mcp',authProfiles:['api-key']}]}]),hasCode('unsupported_auth'));
  const f=await fixture(t);
  await assert.rejects(f.service.create({pluginId:'fixture',definitionId:'service',authProfile:'federation',trusted:true}),hasCode('unsupported_auth'));
  await assert.rejects(f.service.create({pluginId:'fixture',definitionId:'service',authProfile:'none',trusted:false}),hasCode('trust_required'));
  assert.equal(f.observed.fetches,0);assert.equal(f.observed.calls.length,0);
});

test('MCP images are decoded into model content and replayed from receipts without repeating the tool',async t=>{
  const bytes=await sharp({create:{width:2,height:2,channels:3,background:'#3872ff'}}).jpeg().toBuffer();
  const f=await fixture(t,{call:async()=>({content:[{type:'text',text:'Figma frame'},{type:'image',mimeType:'image/jpeg',data:bytes.toString('base64')}],structuredContent:{ok:true}})});
  await f.connect();await f.grant();
  const result=await f.execute();
  assert.equal(result.modelContent[1].type,'image');assert.equal(result.modelContent[1].source.media_type,'image/png');
  const decoded=await sharp(Buffer.from(result.modelContent[1].source.data,'base64')).metadata();
  assert.equal(decoded.width,2);assert.equal(decoded.height,2);
  assert.deepEqual(await f.execute(),result);assert.equal(f.observed.calls.length,1);
});

test('malformed MCP image results stay uncertain and cannot cause an automatic repeat',async t=>{
  const f=await fixture(t,{call:async()=>({content:[{type:'image',mimeType:'image/png',data:Buffer.from('not an image').toString('base64')}],structuredContent:{ok:true}})});
  await f.connect();await f.grant();
  await assert.rejects(f.execute(),hasCode('outcome_unknown'));
  await assert.rejects(f.execute(),hasCode('outcome_unknown'));
  assert.equal(f.observed.calls.length,1);
  assert.deepEqual(await f.store.query('SELECT state,result FROM connector_operations'),[{state:'unknown',result:null}]);
});

test('logout during final result authorization prevents receipt completion and result release',async t=>{
  const f=await fixture(t);await f.connect();await f.grant();let fences=0;
  await assert.rejects(f.execute({authorize:async()=>{if(++fences===5)f.service.clearSession('operator');}}),hasCode('outcome_unknown'));
  assert.equal(f.observed.calls.length,1);
  assert.deepEqual(await f.store.query('SELECT state,result FROM connector_operations'),[{state:'unknown',result:null}]);
});
