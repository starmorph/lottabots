import test from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './database.mjs';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { connectorProvider } from '../src/connections/providers.ts';

const callback='http://127.0.0.1:4320/api/connections/callback';
const code=expected=>error=>error?.code===expected;

test('unconfigured official connectors cannot bypass catalog setup gates through create requests',async t=>{
  const store=await testStore();let network=0;
  const service=await new ConnectionService({repository:new ConnectionRepository(store),redirectUri:callback,
    provider:(pluginId,definitionId)=>connectorProvider(pluginId,definitionId,{env:{}}),
    fetch:async()=>{network++;throw new Error('Setup must not perform network requests');}}).init();
  t.after(()=>service.close());
  const state=await service.state();
  for(const id of ['linear','notion','sanity','custom-mcp'])assert.equal(state.plugins.find(p=>p.id===id).availability,'available');
  for(const [pluginId,definitionId] of [['google-workspace','gmail'],['slack','slack'],['github','github'],['figma','figma']]){
    assert.notEqual(state.plugins.find(p=>p.id===pluginId).availability,'available');
    await service.install(pluginId);
    await assert.rejects(service.create({pluginId,definitionId,authProfile:'oauth',trusted:true}),code('setup_required'));
  }
  assert.equal(network,0);assert.deepEqual((await service.state()).connections,[]);
});

test('official registered profiles keep app credentials private through OAuth, MCP discovery, grants and execution',async t=>{
  const env={CONNECTOR_GOOGLE_CLIENT_ID:'google-client',CONNECTOR_GOOGLE_CLIENT_SECRET:'google-secret-canary',CONNECTOR_GOOGLE_PREVIEW_ENABLED:'true',
    CONNECTOR_SLACK_CLIENT_ID:'slack-client',CONNECTOR_SLACK_CLIENT_SECRET:'slack-secret-canary',
    CONNECTOR_GITHUB_CLIENT_ID:'github-client',CONNECTOR_GITHUB_CLIENT_SECRET:'github-secret-canary',
    CONNECTOR_FIGMA_CLIENT_ID:'figma-client',CONNECTOR_FIGMA_CLIENT_SECRET:'figma-secret-canary',CONNECTOR_FIGMA_CLIENT_APPROVED:'true'};
  const store=await testStore(),repository=new ConnectionRepository(store);
  const profiles=[['google-workspace','gmail'],['slack','slack'],['github','github'],['figma','figma']].map(([pluginId,definitionId])=>({pluginId,definitionId,...connectorProvider(pluginId,definitionId,{env}),oauth:connectorProvider(pluginId,definitionId,{env}).oauth}));
  const effects=[],exchanges=[];
  const fetch=async(url,init)=>{
    const profile=profiles.find(p=>p.oauth.tokenEndpoint===url);
    if(profile){
      const form=new URLSearchParams(init.body);assert.equal(init.redirect,'error');
      if(profile.oauth.tokenEndpointAuthMethod==='client_secret_post')assert.equal(form.get('client_secret'),profile.oauth.clientSecret);
      else assert.ok(init.headers.Authorization?.startsWith('Basic '));
      exchanges.push(profile.pluginId);
      const scope=profile.oauth.scopes.join(profile.oauth.tokenScopeSeparator||' ');
      return Response.json({access_token:`${profile.pluginId}-access-canary`,token_type:profile.pluginId==='slack'?'user':'Bearer',expires_in:3600,
        ...(profile.pluginId==='slack'?{ok:true,authed_user:{scope}}:{scope})});
    }
    const serviceProfile=profiles.find(p=>p.oauth.resource===url);
    assert.ok(serviceProfile,'MCP credentials may only go to the configured resource');
    assert.equal(init.headers.Authorization,`Bearer ${serviceProfile.pluginId}-access-canary`);
    assert.ok(!String(init.body).includes('secret-canary'));
    const request=JSON.parse(init.body);
    if(request.method==='notifications/initialized')return new Response(null,{status:202});
    let result;
    if(request.method==='initialize')result={protocolVersion:'2025-11-25',capabilities:{tools:{}}};
    else if(request.method==='tools/list')result={tools:[{name:'search',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]};
    else if(request.method==='tools/call'){effects.push(serviceProfile.pluginId);result={content:[{type:'text',text:`Result ${serviceProfile.pluginId}-access-canary`}]};}
    else throw new Error('Unexpected MCP method');
    return Response.json({jsonrpc:'2.0',id:request.id,result});
  };
  const service=await new ConnectionService({repository,redirectUri:callback,fetch,
    provider:(pluginId,definitionId)=>connectorProvider(pluginId,definitionId,{env})}).init();
  t.after(()=>service.close());
  for(const profile of profiles){
    await service.install(profile.pluginId);
    const connection=await service.create({pluginId:profile.pluginId,definitionId:profile.definitionId,authProfile:'oauth',trusted:true});
    assert.equal(connection.clientRegistration,'managed');
    const auth=await service.connect(connection.id,{sessionId:'operator',sessionExpiresAt:Date.now()+60_000,clientId:'attacker-client',
      provider:{tokenEndpoint:'https://attacker.example/token',clientSecret:'attacker'}});
    const url=new URL(auth.authorizationUrl);
    assert.equal(url.searchParams.get('client_id'),profile.oauth.clientId);
    assert.ok(!auth.authorizationUrl.includes('secret-canary'));
    assert.deepEqual(await service.toolsForBot('scout'),[]);
    const connected=await service.complete({callbackUrl:`${callback}?code=one-use-code&state=${url.searchParams.get('state')}`,sessionId:'operator',sessionExpiresAt:Date.now()+60_000});
    assert.equal(connected.status,'connected');assert.equal(connected.tools[0].name,'search');
    const args={taskId:'task',callId:profile.pluginId,botId:'scout',connectionId:connection.id,toolName:'search',args:{},authorize:async()=>{}};
    await assert.rejects(service.execute(args),code('forbidden'));
    await service.grant(connection.id,{botId:'scout',tools:['search']});
    assert.match((await service.execute(args)).content[0].text,/\[redacted\]/);
    await service.grant(connection.id,{botId:'scout',tools:[]});
    await assert.rejects(service.execute({...args,callId:`denied-${profile.pluginId}`}),code('forbidden'));
    await service.disconnect(connection.id);
  }
  assert.deepEqual(effects,profiles.map(p=>p.pluginId));assert.deepEqual(exchanges,profiles.map(p=>p.pluginId));
  const publicAndPersisted=JSON.stringify({state:await service.state(),rows:await store.query("SELECT json::text AS data FROM connections UNION ALL SELECT json::text FROM plugin_installations UNION ALL SELECT result::text FROM connector_operations")});
  assert.ok(!publicAndPersisted.includes('secret-canary'));assert.ok(!publicAndPersisted.includes('access-canary'));assert.ok(!publicAndPersisted.includes('one-use-code'));
});
