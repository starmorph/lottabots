import test from 'node:test';
import assert from 'node:assert/strict';
import {ConnectionService} from '../src/connections/service.ts';
import {PluginRegistry} from '../src/connections/registry.ts';
import {McpClient} from '../src/connections/mcp.ts';

const endpoint='https://connector.example/mcp', redirectUri='https://bots.example/api/connections/callback';
const tools=[{name:'read',description:'Read',effect:'read',inputSchema:{type:'object'}}];
function fixture(t,{auth='none'}={}) {
 let now=1000,record={id:'connection-1',pluginId:'fixture',definitionId:'service',name:'Fixture',endpoint,authProfile:auth,createdAt:now,version:1,status:'not_connected',scopes:[],tools:[],trustedAuthorizationOrigins:[]};
 const requests=[];
 const registry=new PluginRegistry([{id:'fixture',name:'Fixture',version:'1',connections:[{id:'service',name:'Service',transport:'mcp',endpoint,authProfiles:['none','oauth']}]}]);
 const repository={store:{},async connection(id){assert.equal(id,record.id);return structuredClone(record);},async saveConnection(value){record=structuredClone(value);},async grants(){return[{botId:'scout',tools:['read'],allowWrites:false,version:1}];},async reserveOperation(){return {fresh:true};},async finishOperation(){}};
 const fetch=async(_url,init)=>{
  const url=new URL(_url);
  if(url.pathname.startsWith('/.well-known/oauth-protected-resource'))return Response.json({resource:endpoint,authorization_servers:[url.origin],scopes_supported:['read']});
  if(url.pathname==='/.well-known/oauth-authorization-server')return Response.json({issuer:url.origin,authorization_endpoint:url.origin+'/authorize',token_endpoint:url.origin+'/token',response_types_supported:['code'],grant_types_supported:['authorization_code'],code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none']});
  if(url.pathname==='/token')return Response.json({access_token:'ACCESS_CANARY',refresh_token:'REFRESH_CANARY',id_token:'ID_CANARY',expires_in:3600,token_type:'Bearer',scope:'read',resource:endpoint});
  const body=JSON.parse(init.body);requests.push({body,headers:init.headers});
  if(body.method==='notifications/initialized')return new Response(null,{status:202});
  const result=body.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}}}:body.method==='tools/list'?{tools:tools.map(tool=>({...tool,annotations:{readOnlyHint:true}}))}:{content:[{type:'text',text:'ok'}]};
  return Response.json({jsonrpc:'2.0',id:body.id,result},{headers:{'mcp-session-id':'remote-session-id'}});
 };
 const make=()=>{const service=new ConnectionService({repository,registry,fetch,redirectUri,now:()=>now});t.after(()=>service.close());return service;};
 return {make,repository,requests,advance:ms=>now+=ms,change:patch=>record={...record,...patch}};
}
test('process replacement loses connector access and requires explicit reconnection',async t=>{
 const f=fixture(t),old=f.make();await old.connect('connection-1',{sessionId:'operator',sessionExpiresAt:10000});
 const before=f.requests.length;old.close();const next=f.make();
 assert.equal(f.requests.length,before,'restart does not reconnect or replay provider requests');
 await assert.rejects(next.check('connection-1'), {code:'reconnect_required'});
 await next.connect('connection-1',{sessionId:'new-operator',sessionExpiresAt:10000});
 assert.ok(f.requests.length>before,'explicit reconnect performs fresh discovery');
});
