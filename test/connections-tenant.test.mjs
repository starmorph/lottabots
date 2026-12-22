import test from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionService } from '../src/connections/service.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { PluginRegistry } from '../src/connections/registry.ts';

const callback='https://bots.example.test/api/connections/callback';
const endpoint='https://service.example.test/mcp';
const tool={name:'search',description:'Search',effect:'read',inputSchema:{type:'object',properties:{},additionalProperties:false}};
const scope=name=>({workspaceId:`workspace-${name}`,userId:`user-${name}`});
const denied=code=>error=>error.code===code;

function fixture(t,name,{onExchange,onList,onAuthorize}={}){
  const identity=scope(name),records=new Map(),grants=new Map(),operations=new Map(),installs=new Map();
  let active=true,exchanges=0,calls=0,lists=0;
  const repository={store:{workspaceId:identity.workspaceId,tenantScoped:true},async init(){},
    async install(p){installs.set(p.id,p);},async listInstallations(){return [...installs.values()];},
    async saveConnection(c){records.set(c.id,structuredClone(c));},async connections(){return [...records.values()];},
    async connection(id){if(!records.has(id))throw Object.assign(new Error('Missing'),{code:'not_found'});return structuredClone(records.get(id));},
    async grants(id){return [...grants.values()].filter(g=>g.connectionId===id);},
    async botGrants(botId){return [...grants.values()].filter(g=>g.botId===botId);},
    async grant(connectionId,botId,input){const g={connectionId,botId,...input,version:1};grants.set(`${connectionId}:${botId}`,g);return g;},
    async reserveOperation(input){const key=`${input.taskId}:${input.callId}`;if(operations.has(key))return {fresh:false,...operations.get(key)};operations.set(key,{...input,state:'pending'});return {fresh:true};},
    async finishOperation(taskId,callId,state,result){Object.assign(operations.get(`${taskId}:${callId}`),{state,result});},
  };
  const registry=new PluginRegistry([{id:'fixture',version:'1',name:'Fixture',connections:[{id:'api',name:'API',transport:'api',adapter:'fake',endpoint,authProfiles:['oauth']}]}]);
  registry.registerAdapter('fake',({accessToken})=>({async listTools(){lists++;await onList?.();return [tool];},async callTool(){calls++;return {content:[{type:'text',text:`Result for ${name}: ${accessToken}`}]};},close(){}}));
  const fetch=async url=>{
    switch(new URL(url).pathname){
      case '/.well-known/oauth-protected-resource/mcp':return Response.json({resource:endpoint,authorization_servers:['https://service.example.test']});
      case '/.well-known/oauth-authorization-server':return Response.json({issuer:'https://service.example.test',authorization_endpoint:'https://service.example.test/authorize',token_endpoint:'https://service.example.test/token',response_types_supported:['code'],code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none']});
      case '/token':exchanges++;await onExchange?.();return Response.json({access_token:`secret-${name}`,token_type:'Bearer',expires_in:3600});
      default:throw new Error('Unexpected URL');
    }
  };
  const authorize=async()=>{await onAuthorize?.();if(!active)throw Object.assign(new Error('Membership removed'),{code:'forbidden'});};
  const context={...identity,authorize};
  const session={...context,sessionId:'same-session-id',sessionExpiresAt:Date.now()+60_000,clientId:'public-client'};
  const service=new ConnectionService({repository,registry,fetch,scope:identity,redirectUri:callback});
  t.after(()=>service.close());
  const setup=async()=>{await service.install('fixture',context);const c=await service.create({pluginId:'fixture',definitionId:'api',authProfile:'oauth',trusted:true},context);return c.id;};
  const begin=async id=>{const result=await service.connect(id,session);return `${callback}?state=${new URL(result.authorizationUrl).searchParams.get('state')}&code=fake-code`;};
  const complete=url=>service.complete({...session,callbackUrl:url});
  const execute=(id,extra={})=>service.execute({...context,taskId:'same-task',callId:'same-call',botId:'scout',connectionId:id,toolName:'search',args:{},...extra});
  return {service,repository,identity,context,session,setup,begin,complete,execute,operations,disable(){active=false;},get exchanges(){return exchanges;},get calls(){return calls;},get lists(){return lists;}};
}

test('tenant service requires an immutable owner and matching scoped repository',()=>{
  const repository={store:{tenantScoped:true,workspaceId:'workspace-a'}};
  assert.throws(()=>new ConnectionService({repository,redirectUri:callback}),denied('invalid_configuration'));
  assert.throws(()=>new ConnectionService({repository,scope:scope('b'),redirectUri:callback}),denied('invalid_configuration'));
});

test('foreign user/workspace contexts cannot mutate or inspect the owner connection',async t=>{
  const a=fixture(t,'a'),id=await a.setup(),url=await a.begin(id);
  const bad=[undefined,scope('b'),{...scope('a'),userId:'user-b'},{...scope('a'),workspaceId:'workspace-b'}];
  for(const context of bad){
    await assert.rejects(a.service.state(context),denied('forbidden'));
    await assert.rejects(a.service.install('fixture',context),denied('forbidden'));
    await assert.rejects(a.service.create({pluginId:'fixture'},context),denied('forbidden'));
    await assert.rejects(a.service.check(id,context),denied('forbidden'));
    await assert.rejects(a.service.disconnect(id,context),denied('forbidden'));
    await assert.rejects(a.service.grant(id,{botId:'scout',tools:[]},context),denied('forbidden'));
    await assert.rejects(a.service.toolsForBot('scout',context),denied('forbidden'));
    await assert.rejects(a.service.complete({...a.session,userId:context?.userId,workspaceId:context?.workspaceId,callbackUrl:url}),denied('forbidden'));
  }
  assert.equal(a.exchanges,0);
  await a.complete(url); // Rejected foreign callbacks do not consume owner's flow.
  assert.equal(a.exchanges,1);
});

test('two services cannot share OAuth states, tokens, grants, receipts or logout effects',async t=>{
  const a=fixture(t,'a'),b=fixture(t,'b'),aid=await a.setup(),bid=await b.setup();
  const aurl=await a.begin(aid),burl=await b.begin(bid);
  await assert.rejects(b.complete(aurl),denied('invalid_callback'));
  await assert.rejects(a.complete(burl),denied('invalid_callback'));
  assert.equal(a.exchanges+b.exchanges,0);
  await a.complete(aurl);await b.complete(burl);
  await a.service.grant(aid,{botId:'scout',tools:['search']},a.context);
  await assert.rejects(b.execute(bid),denied('forbidden'));
  await b.service.grant(bid,{botId:'scout',tools:['search']},b.context);
  await assert.rejects(a.execute(aid,{...b.identity}),denied('forbidden'));
  const ar=await a.execute(aid),br=await b.execute(bid);
  assert.match(ar.content[0].text,/Result for a: \[redacted\]/);
  assert.match(br.content[0].text,/Result for b: \[redacted\]/);
  assert.equal(a.calls,1);assert.equal(b.calls,1);
  a.service.clearSession('same-session-id');
  assert.equal((await a.service.toolsForBot('scout',a.context))[0].available,false);
  assert.equal((await b.service.toolsForBot('scout',b.context))[0].available,true);
  await assert.rejects(a.execute(aid,{callId:'new'}),denied('reconnect_required'));
  await b.execute(bid,{callId:'new'});assert.equal(b.calls,2);
});

test('broker independently rejects foreign scope without consuming the legitimate callback',async t=>{
  const a=fixture(t,'a'),id=await a.setup(),url=await a.begin(id);
  await assert.rejects(a.service.oauth.complete({callbackUrl:url,sessionId:a.session.sessionId,...scope('b')}),denied('forbidden'));
  assert.equal(a.exchanges,0);await a.complete(url);assert.equal(a.exchanges,1);
});

test('caller mutation cannot rebind the service owner scope',async t=>{
  const a=fixture(t,'a'),id=await a.setup();
  a.identity.workspaceId='workspace-b';a.identity.userId='user-b';
  await assert.rejects(a.service.state(a.identity),denied('forbidden'));
  assert.equal((await a.service.state(a.context)).connections[0].id,id);
});

test('membership removed during code exchange never installs or discovers the token',async t=>{
  let f;f=fixture(t,'a',{onExchange:async()=>f.disable()});const id=await f.setup(),url=await f.begin(id);
  await assert.rejects(f.complete(url),denied('forbidden'));
  assert.equal(f.exchanges,1);assert.equal(f.lists,0);
  await assert.rejects(f.service.check(id,f.context),denied('reconnect_required'));
});

test('membership removed during post-callback discovery drops the installed credential',async t=>{
  let f;f=fixture(t,'a',{onList:async()=>f.disable()});const id=await f.setup(),url=await f.begin(id);
  await assert.rejects(f.complete(url),denied('forbidden'));
  await assert.rejects(f.service.check(id,f.context),denied('reconnect_required'));
});

test('callback requires fresh membership authorization and execution rechecks before dispatch',async t=>{
  const f=fixture(t,'a'),id=await f.setup(),url=await f.begin(id);
  await assert.rejects(f.service.complete({...f.session,authorize:undefined,callbackUrl:url}),denied('unauthorized'));
  assert.equal(f.exchanges,0);await f.complete(url);
  await f.service.grant(id,{botId:'scout',tools:['search']},f.context);
  let checks=0;
  await assert.rejects(f.execute(id,{authorize:async()=>{if(++checks>1)throw Object.assign(new Error('Revoked'),{code:'forbidden'});}}));
  assert.equal(f.calls,0);assert.equal([...f.operations.values()][0].state,'unknown');
});

test('tenant repository never creates fallback tables and scopes catalog conflict keys',async()=>{
  const queries=[];
  const repository=new ConnectionRepository({tenantScoped:true,workspaceId:'workspace-a',async transaction(fn){return fn();},async query(sql){queries.push(sql);return [];}});
  await repository.init();await repository.install({id:'notion',version:'1'});
  assert.equal(queries.some(sql=>/CREATE TABLE/.test(sql)),false);
  assert.match(queries[0],/UPDATE connector_operations/);
  assert.match(queries[1],/ON CONFLICT\(workspace_id,id\)/);
});

test('scoped tool checks require fresh membership and drop credentials on failure',async t=>{
  const f=fixture(t,'a'),id=await f.setup();await f.complete(await f.begin(id));
  const lists=f.lists;
  await assert.rejects(f.service.check(id,f.identity),denied('unauthorized'));
  assert.equal(f.lists,lists);
  await assert.rejects(f.service.check(id,f.context),denied('reconnect_required'));
});

test('revocation during discovered-tool persistence prevents successful callback and token retention',async t=>{
  const f=fixture(t,'a'),id=await f.setup(),url=await f.begin(id),save=f.repository.saveConnection;
  f.repository.saveConnection=async record=>{await save(record);if(record.tools?.length)f.disable();};
  await assert.rejects(f.complete(url),denied('forbidden'));
  await assert.rejects(f.service.check(id,f.context),denied('reconnect_required'));
});

test('completed receipt replay rechecks membership after repository awaits',async t=>{
  const f=fixture(t,'a'),id=await f.setup();await f.complete(await f.begin(id));
  await f.service.grant(id,{botId:'scout',tools:['search']},f.context);await f.execute(id);
  const reserve=f.repository.reserveOperation;
  f.repository.reserveOperation=async input=>{const result=await reserve(input);f.disable();return result;};
  await assert.rejects(f.execute(id),denied('forbidden'));
  assert.equal(f.calls,1);
});

test('completed receipt replay enters the transactional grant fence without redispatching',async t=>{
  const f=fixture(t,'a'),id=await f.setup();await f.complete(await f.begin(id));
  await f.service.grant(id,{botId:'scout',tools:['search']},f.context);await f.execute(id);
  let fenced=false;
  await assert.rejects(f.execute(id,{dispatch:async read=>{
    fenced=true;f.repository.grants=async()=>[];return read();
  }}),denied('forbidden'));
  assert.equal(fenced,true);assert.equal(f.calls,1);
});
