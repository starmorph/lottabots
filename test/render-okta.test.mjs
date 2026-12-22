import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
import {createRenderOktaIdentity,RENDER_OKTA_ISSUER} from '../src/identity/render-okta.ts';
import {hostedConfig,frontendEnvironment} from '../src/hosted/config.ts';

const keys=await generateKeyPair('RS256'),jwk={...await exportJWK(keys.publicKey),kid:'test-key',use:'sig',alg:'RS256'};
const context={userId:'usr_alice',workspaceId:'ws_alice',authorizationVersion:1};
const req=token=>({headers:{'x-forwarded-access-token':token}});
async function fixture(t,options={}){
 let time=Date.now(),userinfoCalls=0,resolveCalls=0;const ended=[],requests=[];
 const transport=async(url,init)=>{requests.push({url,init});if(String(url).endsWith('/keys'))return Response.json({keys:[jwk]});userinfoCalls++;return Response.json({sub:'00u-immutable-alice',email:'alice@example.com',name:'Alice'});};
 const identity=createRenderOktaIdentity({clientId:'client-bots',fetch:transport,now:()=>time,authorizeIdentity:async input=>{resolveCalls++;assert.deepEqual(input,{issuer:RENDER_OKTA_ISSUER,subject:'00u-immutable-alice',displayName:'Alice'});return context;},onSessionEnd:id=>ended.push(id),...options});
 t.after(()=>identity.close());
 const token=async(claims={},header={})=>new SignJWT({iss:RENDER_OKTA_ISSUER,sub:'alice@example.com',cid:'client-bots',iat:Math.floor(time/1000),exp:Math.floor(time/1000)+3600,...claims}).setProtectedHeader({alg:'RS256',kid:'test-key',...header}).sign(keys.privateKey);
 return {identity,token,ended,requests,advance:ms=>time+=ms,counts:()=>({userinfoCalls,resolveCalls})};
}
test('proxy verifies tokens, binds client, uses stable userinfo subject and rechecks membership on cached requests',async t=>{
 const f=await fixture(t),bearer=await f.token(),request=req(bearer);
 const session=await f.identity.authenticate(request);assert.deepEqual({...session,id:undefined,expiresAt:undefined},{...context,id:undefined,expiresAt:undefined,issuer:RENDER_OKTA_ISSUER,subject:'00u-immutable-alice'});
 assert.deepEqual(await f.identity.authenticate(request),session);assert.deepEqual(f.counts(),{userinfoCalls:1,resolveCalls:2});
 f.advance(60_001);assert.deepEqual(await f.identity.authenticate(request),session);assert.equal(f.counts().userinfoCalls,2);
 assert(!JSON.stringify(session).includes(bearer));assert(!JSON.stringify(session).includes('alice@example.com'));
 assert.equal(f.requests.filter(r=>r.url.endsWith('/userinfo'))[0].init.headers.Authorization,`Bearer ${bearer}`);
 assert(f.requests.every(r=>String(r.url).startsWith(RENDER_OKTA_ISSUER+'/oauth2/v1/')&&r.init.redirect==='error'));
 assert.equal(await f.identity.authenticate({headers:{'gap-auth':'alice@example.com'}}),null);
 f.identity.logout(request);assert.deepEqual(f.ended,[session.id]);await assert.rejects(f.identity.authenticate(request),{code:'sign_in_failed'});
});
test('forged, expired, wrong issuer/client, duplicate and malformed proxy tokens fail before userinfo',async t=>{
 const f=await fixture(t),good=await f.token();
 const bad=[await f.token({iss:'https://other.okta.com'}),await f.token({cid:'other-app'}),await f.token({exp:1}),await f.token({exp:undefined}),await f.token({iat:9999999999}),good.slice(0,good.lastIndexOf('.')+1)+'AA','a.b.c',`${good}, ${good}`,[good,good]];
 for(const token of bad)await assert.rejects(f.identity.authenticate(req(token)),{code:'sign_in_failed'});
 await assert.rejects(f.identity.authenticate({...req(good),rawHeaders:['X-Forwarded-Access-Token',good,'x-forwarded-access-token',good]}),{code:'sign_in_failed'});
 assert.equal(f.counts().userinfoCalls,0);
});
test('unprovisioned users do not sign up and may retry after explicit provisioning; provider errors do not leak tokens',async t=>{
 let granted=false;const f=await fixture(t,{authorizeIdentity:async()=>{if(!granted)throw new Error('Private membership detail');return context;}}),bearer=await f.token();
 await assert.rejects(f.identity.authenticate(req(bearer)),{code:'operator_denied'});granted=true;
 assert.equal((await f.identity.authenticate(req(bearer))).userId,context.userId);
 const broken=await fixture(t,{fetch:async url=>{if(String(url).endsWith('/keys'))return Response.json({keys:[jwk]});throw new Error(bearer);}});
 await assert.rejects(broken.identity.authenticate(req(bearer)),error=>error.code==='sign_in_failed'&&!String(error).includes(bearer));
});
test('revocation and shutdown fence in-flight identity resolution and clear connector sessions',async t=>{
 let release,started;const signal=new Promise(resolve=>started=resolve),pending=new Promise(resolve=>release=resolve);
 const f=await fixture(t,{authorizeIdentity:async()=>{started();await pending;return context;}}),bearer=await f.token();
 const authentication=f.identity.authenticate(req(bearer));await signal;f.identity.revokeUser(context.userId);release();await assert.rejects(authentication,{code:'sign_in_failed'});
 const g=await fixture(t),session=await g.identity.authenticate(req(await g.token()));assert.equal(g.identity.revokeUser(context.userId),1);assert.deepEqual(g.ended,[session.id]);
 const h=await fixture(t);h.identity.close();assert.equal(await h.identity.authenticate(req(await h.token())),null);
});
test('userinfo substitution, redirects, missing immutable subject and bounded session capacity fail closed',async t=>{
 for(const response of [()=>new Response('',{status:302,headers:{location:'https://evil.example'}}),()=>Response.json({email:'alice@example.com'}),()=>Response.json({sub:'x'.repeat(2000)})]){
  const f=await fixture(t,{fetch:async url=>String(url).endsWith('/keys')?Response.json({keys:[jwk]}):response()});await assert.rejects(f.identity.authenticate(req(await f.token())),{code:'sign_in_failed'});
 }
 let subject='00u-first';const f=await fixture(t,{fetch:async url=>String(url).endsWith('/keys')?Response.json({keys:[jwk]}):Response.json({sub:subject}),authorizeIdentity:async()=>context});const bearer=await f.token();await f.identity.authenticate(req(bearer));subject='00u-other';f.advance(60_001);await assert.rejects(f.identity.authenticate(req(bearer)),{code:'sign_in_failed'});
 const bounded=await fixture(t,{maxSessions:1});await bounded.identity.authenticate(req(await bounded.token({jti:'one'})));await assert.rejects(bounded.identity.authenticate(req(await bounded.token({jti:'two'}))),{code:'session_limit'});
});
test('the distribution rejects legacy proxy configuration, even alongside another auth mode',()=>{
 const env={DATABASE_URL:'postgresql://db.example/bots',APP_URL:'https://bots.example',BRIDGE_SECRET:'b'.repeat(40),EXECUTION_ENABLED:'false',MULTI_USER:'true',OIDC_ISSUER:'https://identity.example',OIDC_CLIENT_ID:'example'};
 assert.throws(()=>hostedConfig({...env,RENDER_OKTA_CLIENT_ID:'legacy'}), /Legacy proxy/);
 assert.throws(()=>hostedConfig({...env,RENDER_OKTA_SELF_SERVICE:'true'}), /Legacy proxy/);
 assert(!JSON.stringify(frontendEnvironment(hostedConfig(env),9999,env)).includes('identity.example'));
});
