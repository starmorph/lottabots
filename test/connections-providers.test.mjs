import test from 'node:test';
import assert from 'node:assert/strict';
import { OFFICIAL_CONNECTORS, connectorProvider, withoutConnectorCredentials } from '../src/connections/providers.ts';
import { OAuthBroker } from '../src/connections/oauth.ts';

const secrets={CONNECTOR_GOOGLE_CLIENT_ID:'google-client',CONNECTOR_GOOGLE_CLIENT_SECRET:'google-secret-canary',CONNECTOR_SLACK_CLIENT_ID:'slack-client',CONNECTOR_SLACK_CLIENT_SECRET:'slack-secret-canary',CONNECTOR_GITHUB_CLIENT_ID:'github-client',CONNECTOR_GITHUB_CLIENT_SECRET:'github-secret-canary',CONNECTOR_FIGMA_CLIENT_ID:'figma-client',CONNECTOR_FIGMA_CLIENT_SECRET:'figma-secret-canary'};
const allConfigured={...secrets,CONNECTOR_GOOGLE_PREVIEW_ENABLED:'true',CONNECTOR_FIGMA_CLIENT_APPROVED:'true'};

test('child process environments cannot authorize with backend connector registrations',()=>{
  const backend={...allConfigured,CONNECTOR_FUTURE_SECRET:'future-canary',PATH:'/usr/bin',PUBLIC_URL:'https://bots.example'};
  const child=withoutConnectorCredentials(backend);
  assert.deepEqual(child,{PATH:'/usr/bin',PUBLIC_URL:'https://bots.example'});
  assert.equal(connectorProvider('github','github',{env:child}).availability,'setup_required');
  assert.equal(connectorProvider('github','github',{env:backend}).availability,'available');
  assert.equal(backend.CONNECTOR_FUTURE_SECRET,'future-canary');
});

test('official connector catalog follows priority order and includes fixed public endpoints without credentials',()=>{
  assert.deepEqual(OFFICIAL_CONNECTORS.map(p=>p.id),['render','linear','notion','google-workspace','slack','github','figma','sanity']);
  assert.equal(OFFICIAL_CONNECTORS.find(p=>p.id==='linear').connections[0].endpoint,'https://mcp.linear.app/mcp/readonly');
  assert.deepEqual(OFFICIAL_CONNECTORS.find(p=>p.id==='linear').connections[0].scopes,['read']);
  assert.deepEqual(OFFICIAL_CONNECTORS.find(p=>p.id==='google-workspace').connections.map(d=>d.id),['gmail','drive','docs','sheets','calendar']);
  for(const p of OFFICIAL_CONNECTORS)for(const d of p.connections){
    const url=new URL(d.endpoint);assert.equal(url.protocol,'https:');assert.equal(url.username,'');assert.equal(url.password,'');
    assert.deepEqual(d.authProfiles,['render-api-key','notion-api-token'].includes(d.id)?['api-key']:['oauth']);assert.ok(!d.scopes.includes('offline_access'));
    assert.ok(Object.isFrozen(d));assert.ok(Object.isFrozen(d.scopes));
  }
  const json=JSON.stringify(OFFICIAL_CONNECTORS);
  for(const value of Object.values(secrets))assert.ok(!json.includes(value));
});

test('Linear, Notion and Sanity are configured for generic discovery without server secrets; unsupported definitions remain blocked',()=>{
  for(const pluginId of ['linear','notion','sanity']){
    const status=connectorProvider(pluginId,pluginId,{env:{}});
    assert.equal(status.availability,'available');assert.equal(status.oauth,undefined);
  }
  assert.equal(connectorProvider('google-workspace','unknown',{env:allConfigured}).availability,'setup_required');
  assert.equal(connectorProvider('custom-mcp','custom',{env:{}}).availability,'available');
});

test('Google preview and client credentials are both mandatory with product-specific read-only permissions',()=>{
  const definitions=OFFICIAL_CONNECTORS.find(p=>p.id==='google-workspace').connections;
  for(const d of definitions){
    for(const env of [{},secrets,{CONNECTOR_GOOGLE_PREVIEW_ENABLED:'true',CONNECTOR_GOOGLE_CLIENT_ID:'id'}])assert.equal(connectorProvider('google-workspace',d.id,{env}).availability,'setup_required');
    const ready=connectorProvider('google-workspace',d.id,{env:allConfigured});
    assert.equal(ready.availability,'available');assert.equal(ready.oauth.resource,d.endpoint);
    assert.equal(ready.oauth.issuer,'https://accounts.google.com');
    assert.equal(ready.oauth.authorizationEndpoint,'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(ready.oauth.tokenEndpoint,'https://oauth2.googleapis.com/token');
    assert.equal(ready.oauth.tokenEndpointAuthMethod,'client_secret_post');assert.equal(ready.oauth.includeResource,false);
    assert.deepEqual(ready.oauth.scopes,d.scopes);
    assert.ok(ready.oauth.scopes.every(s=>s.endsWith('.readonly')||s.endsWith('.freebusy')));
    assert.equal(ready.oauth.allowMissingExpiry,undefined);
  }
});

test('Slack uses its MCP user-token profile and no messaging permissions',()=>{
  assert.equal(connectorProvider('slack','slack',{env:{}}).availability,'setup_required');
  const {oauth}=connectorProvider('slack','slack',{env:allConfigured});
  assert.equal(oauth.resource,'https://mcp.slack.com/mcp');assert.equal(oauth.issuer,'https://mcp.slack.com');
  assert.equal(oauth.authorizationEndpoint,'https://slack.com/oauth/v2_user/authorize');
  assert.equal(oauth.tokenEndpoint,'https://slack.com/api/oauth.v2.user.access');assert.equal(oauth.tokenEndpointAuthMethod,'client_secret_post');
  assert.equal(oauth.authorizationScopeParameter,'scope');assert.equal(oauth.authorizationScopeSeparator,',');assert.equal(oauth.tokenScopeSeparator,',');
  assert.equal(oauth.tokenResponseProfile,'slack-user');assert.equal(oauth.allowMissingExpiry,true);
  assert.ok(oauth.scopes.every(s=>!s.endsWith(':write')));assert.ok(!oauth.scopes.includes('chat:write'));assert.ok(!oauth.scopes.includes('search:read.im'));
});

test('GitHub defaults to public-repository scopes and private repository breadth requires an explicit server flag',()=>{
  assert.equal(connectorProvider('github','github',{env:{}}).availability,'setup_required');
  const standard=connectorProvider('github','github',{env:allConfigured});
  assert.equal(standard.oauth.resource,'https://api.githubcopilot.com/mcp/readonly');assert.equal(standard.oauth.issuer,'https://github.com/login/oauth');
  assert.deepEqual(standard.oauth.scopes,['read:user','read:org']);assert.equal(standard.oauth.allowMissingExpiry,true);assert.equal(standard.oauth.tokenScopeSeparator,',');
  assert.ok(!connectorProvider('github','github',{env:{...allConfigured,CONNECTOR_GITHUB_PRIVATE_REPOS:'TRUE'}}).oauth.scopes.includes('repo'));
  const privateAccess=connectorProvider('github','github',{env:{...allConfigured,CONNECTOR_GITHUB_PRIVATE_REPOS:'true'}});
  assert.deepEqual(privateAccess.oauth.scopes,['read:user','read:org','repo']);assert.match(privateAccess.statusMessage,/permits writes outside MCP/);
});

test('Figma remains unavailable until both client approval and registration are explicitly configured',()=>{
  for(const env of [{},secrets,{CONNECTOR_FIGMA_CLIENT_APPROVED:'true'}])assert.equal(connectorProvider('figma','figma',{env}).availability,'setup_required');
  const configured=connectorProvider('figma','figma',{env:allConfigured});
  assert.equal(configured.availability,'available');assert.equal(configured.oauth.authorizationEndpoint,'https://www.figma.com/oauth/mcp');
  assert.equal(configured.oauth.tokenEndpoint,'https://api.figma.com/v1/oauth/token');assert.deepEqual(configured.oauth.scopes,['mcp:connect']);
  assert.equal(configured.oauth.includeResource,true);
  assert.equal(configured.oauth.registrationEndpoint,undefined);assert.equal(configured.oauth.allowMissingExpiry,undefined);
});

test('GitHub coding is a separate opt-in definition and leaves existing read-only connections unchanged',()=>{
  const coding=connectorProvider('github','github-coding',{env:allConfigured});
  assert.equal(coding.oauth.resource,'https://api.githubcopilot.com/mcp/');
  assert.deepEqual(coding.oauth.scopes,['read:user','read:org','public_repo']);
  assert.match(coding.statusMessage,/explicitly allow writes/);
  assert.equal(connectorProvider('github','github',{env:allConfigured}).oauth.resource,'https://api.githubcopilot.com/mcp/readonly');
  assert.ok(connectorProvider('github','github-coding',{env:{...allConfigured,CONNECTOR_GITHUB_PRIVATE_REPOS:'true'}}).oauth.scopes.includes('repo'));
  assert.equal(connectorProvider('github','github-coding',{env:{}}).availability,'setup_required');
});

test('provider status JSON and spreads cannot expose private registration profiles, and malformed environment values stay blocked',()=>{
  for(const p of OFFICIAL_CONNECTORS)for(const d of p.connections){
    const status=connectorProvider(p.id,d.id,{env:allConfigured});
    assert.deepEqual(Object.keys(status),['availability','statusMessage']);
    const publicJson=JSON.stringify({...status});
    for(const value of Object.values(secrets))assert.ok(!publicJson.includes(value));
    assert.ok(!publicJson.includes('clientSecret'));
    if(status.oauth){assert.ok(Object.isFrozen(status.oauth));assert.ok(Object.isFrozen(status.oauth.scopes));}
  }
  for(const value of ['', ' ', 'secret\n', 'a'.repeat(4097),42,null]){
    const status=connectorProvider('slack','slack',{env:{...allConfigured,CONNECTOR_SLACK_CLIENT_SECRET:value}});
    assert.equal(status.availability,'setup_required');assert.equal(status.oauth,undefined);
  }
});

test('provider registration length limits agree with the OAuth broker before reporting availability',async t=>{
  for(const value of ['', ' ', 'client\tvalue', 'a'.repeat(2049),42,null])
    assert.equal(connectorProvider('slack','slack',{env:{...allConfigured,CONNECTOR_SLACK_CLIENT_ID:value}}).availability,'setup_required');
  const provider=connectorProvider('slack','slack',{env:{...allConfigured,CONNECTOR_SLACK_CLIENT_ID:'a'.repeat(2048),CONNECTOR_SLACK_CLIENT_SECRET:'b'.repeat(4096)}});
  assert.equal(provider.availability,'available');
  const broker=new OAuthBroker({redirectUri:'http://127.0.0.1:4320/api/connections/callback',fetch:async()=>{throw new Error('Registered profile must not discover or register');}});
  t.after(()=>broker.close());
  const begun=await broker.begin({connectionId:'connection',endpoint:provider.oauth.resource,sessionId:'session',provider:provider.oauth});
  assert.equal(new URL(begun.authorizationUrl).searchParams.get('client_id').length,2048);
});

test('every configured provider completes the actual broker contract without discovery or credential leakage',async t=>{
  const callback='http://127.0.0.1:4320/api/connections/callback';
  for(const p of OFFICIAL_CONNECTORS)for(const d of p.connections){
    const provider=connectorProvider(p.id,d.id,{env:allConfigured});
    if(!provider.oauth)continue;
    const profile=provider.oauth;let requests=0;
    const broker=new OAuthBroker({redirectUri:callback,now:()=>1000,fetch:async(url,init)=>{
      requests++;assert.equal(url,profile.tokenEndpoint);
      const body=new URLSearchParams(init.body);
      assert.equal(body.get('client_id'),profile.clientId);assert.equal(body.get('client_secret'),profile.clientSecret);
      assert.equal(body.get('resource'),profile.includeResource?profile.resource:null);assert.ok(body.get('code_verifier'));
      return Response.json(profile.tokenResponseProfile==='slack-user'?
        {ok:true,access_token:'ephemeral-fixture-token',token_type:'user',authed_user:{scope:profile.scopes.join(',')}}:
        {access_token:'ephemeral-fixture-token',token_type:'Bearer',scope:profile.scopes.join(profile.tokenScopeSeparator||' '),...(profile.allowMissingExpiry?{}:{expires_in:3600})});
    }});
    t.after(()=>broker.close());
    const begun=await broker.begin({connectionId:'connection',endpoint:d.endpoint,sessionId:'session',provider:profile});
    const url=new URL(begun.authorizationUrl),scopeParameter=profile.authorizationScopeParameter||'scope';
    assert.equal(`${url.origin}${url.pathname}`,profile.authorizationEndpoint);
    assert.equal(url.searchParams.get(scopeParameter),profile.scopes.join(profile.authorizationScopeSeparator||' '));
    assert.equal(url.searchParams.get('resource'),profile.includeResource?profile.resource:null);assert.equal(url.searchParams.get('code_challenge_method'),'S256');
    assert.equal(url.searchParams.get('client_secret'),null);assert.ok(!JSON.stringify(begun).includes(profile.clientSecret));
    const result=await broker.complete({callbackUrl:`${callback}?state=${url.searchParams.get('state')}&code=fixture-code`,sessionId:'session'});
    assert.equal(requests,1);assert.deepEqual(result.scopes,profile.scopes);assert.equal(result.accessToken,'ephemeral-fixture-token');
    assert.equal(result.expiresAt,1000+(profile.allowMissingExpiry?8*3600_000:3600_000));
    assert.ok(!JSON.stringify(result).includes(profile.clientSecret));
  }
});
