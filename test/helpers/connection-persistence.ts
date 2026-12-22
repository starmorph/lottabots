import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { VaultCipher } from '../../src/vault/cipher.ts';
import { ConnectionService } from '../../src/connections/service.ts';
import { ConnectionRepository } from '../../src/connections/repository.ts';
import { PluginRegistry } from '../../src/connections/registry.ts';
import type { ConnectionFetch, ConnectionScope, OAuthProvider } from '../../src/connections/types.ts';
import type { Store } from '../../src/store.ts';
export const endpoint='https://connector.example/mcp', callback='https://bots.example/api/connections/callback';
export const access='access-test-canary', refresh='refresh-test-canary', idToken='id-test-canary';
export function testCipher(key=Buffer.alloc(32, 17)): VaultCipher {
  return {
    async seal(value,context){const iv=randomBytes(12), c=createCipheriv('aes-256-gcm',key,iv);c.setAAD(Buffer.from(JSON.stringify(context)));return 'vault:v1:'+Buffer.concat([iv,c.update(value),c.final(),c.getAuthTag()]).toString('base64');},
    async open(value,context){const b=Buffer.from(value.slice('vault:v1:'.length),'base64'),c=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));c.setAAD(Buffer.from(JSON.stringify(context)));c.setAuthTag(b.subarray(-16));return Buffer.concat([c.update(b.subarray(12,-16)),c.final()]);}
  };
}
export const oauth:OAuthProvider={resource:endpoint,issuer:'https://connector.example',clientId:'client',authorizationEndpoint:'https://connector.example/authorize',tokenEndpoint:'https://connector.example/token',scopes:['read'],allowMissingExpiry:true};
export async function persistentService(store:Store, options:{cipher?:VaultCipher; now?:()=>number; fetch?:ConnectionFetch; scope?:ConnectionScope; oauth?:OAuthProvider; tokenResponse?:Record<string,unknown>; transport?:'api'|'mcp'}={}) {
  const observed={exchanges:0,refreshes:0,calls:0,lists:0,initializations:0};
  const transport=options.transport??'api';
  const registry=new PluginRegistry([{id:'fixture',version:'1',name:'Fixture',description:'test',skills:[],connections:[{id:'api',name:'API',transport,...(transport==='api'?{adapter:'fixture'}:{}),endpoint,authProfiles:['oauth'],scopes:['read']}]}]);
  // A real MCP server rejects tool calls on a session that never initialized.
  let initialized=false;
  const mcp=async(body:string):Promise<Response>=>{
    const message=JSON.parse(body) as {id?:number;method:string};
    const reply=(result:unknown)=>Response.json({jsonrpc:'2.0',id:message.id,result},{headers:{'mcp-session-id':'session-1'}});
    if(message.method==='initialize'){observed.initializations++;initialized=true;return reply({protocolVersion:'2025-06-18',capabilities:{tools:{}}});}
    if(message.method==='notifications/initialized')return new Response(null,{status:202});
    if(!initialized)return new Response('not initialized',{status:400});
    if(message.method==='tools/list'){observed.lists++;return reply({tools:[{name:'read',description:'read',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true}}]});}
    if(message.method==='tools/call'){observed.calls++;return reply({content:[{type:'text',text:'success'}]});}
    return new Response('unknown method',{status:400});
  };
  registry.registerAdapter('fixture',({accessToken})=>({
    async listTools(){observed.lists++;return [{name:'read',description:'read',effect:'read',inputSchema:{type:'object',properties:{},additionalProperties:false}}];},
    async callTool(){observed.calls++;if(!accessToken)throw new Error('No access');return {content:[{type:'text',text:'success'}]};},
  }));
  const fetch:ConnectionFetch=options.fetch ?? (async(url,init)=>{
    if(transport==='mcp'&&String(url)===endpoint)return mcp(String(init?.body));
    const params=new URLSearchParams(String(init?.body));
    const renewing=params.get('grant_type')==='refresh_token';
    if(renewing)observed.refreshes++;else observed.exchanges++;
    return Response.json({access_token:renewing?'rotated-access-canary':access,refresh_token:renewing?'rotated-refresh-canary':refresh,id_token:idToken,expires_in:3600,refresh_token_expires_in:86400,token_type:'Bearer',scope:'read',...options.tokenResponse});
  });
  const service=await new ConnectionService({repository:new ConnectionRepository(store),registry,fetch,redirectUri:callback,credentialCipher:options.cipher??testCipher(),now:options.now??(()=>1000),scope:options.scope,provider:()=>({availability:'available',statusMessage:'',oauth:options.oauth??oauth})}).init();
  const context=options.scope?{...options.scope,authorize:async()=>{}}:undefined;
  const connect=async(id?:string)=>{
    if(!id){await service.install('fixture',context);id=(await service.create({pluginId:'fixture',definitionId:'api',authProfile:'oauth',trusted:true},context)).id;}
    const session={...context,sessionId:'browser',sessionExpiresAt:(options.now?.()??1000)+60000};
    const begun=await service.connect(id,session);
    if(!('authorizationUrl' in begun) || !begun.authorizationUrl)throw new Error('No authorization URL');
    const state=new URL(begun.authorizationUrl).searchParams.get('state');
    await service.complete({...session,callbackUrl:`${callback}?state=${state}&code=test`});
    return id;
  };
  const execute=(id:string,callId='call')=>service.execute({...context,authorize:async()=>{},connectionId:id,botId:'scout',taskId:'test-task',callId,toolName:'read',args:{}});
  return {service,observed,connect,execute,context};
}
