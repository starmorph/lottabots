import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {hostedConfig,frontendEnvironment} from '../src/hosted/config.ts';
import {acquireStore,startHosted,listen} from '../src/hosted.ts';
import {Store,BOT_DEFAULTS} from '../src/store.ts';
import {createApp} from '../src/server.ts';
import {testStore} from './database.mjs';

const environment=()=>({DATABASE_URL:'postgresql://db.example/bots',APP_URL:'https://bots.example',BRIDGE_SECRET:'b'.repeat(40),WORKFLOW_SLUG:'bots',APP_PASSWORD:'generated-hosted-password-fixture',AGENT_CONFIGURED:'true'});
test('hosted config requires Postgres, HTTPS, a strong password, secure cookies and hosted Workflow routing',()=>{
 const env=environment(),config=hostedConfig(env);
 assert.equal(config.app.publicUrl,env.APP_URL);assert.equal(config.app.oidc,undefined);assert.equal(config.app.secureCookies,true);assert.equal(config.app.password,env.APP_PASSWORD);assert.equal(config.app.agentConfigured,true);
 for(const key of ['DATABASE_URL','APP_URL','BRIDGE_SECRET','WORKFLOW_SLUG','APP_PASSWORD']){const invalid={...env};delete invalid[key];assert.throws(()=>hostedConfig(invalid),new RegExp(key));}
 for(const patch of [{APP_PASSWORD:'short'},{APP_PASSWORD:' '.repeat(20)},{APP_URL:'http://bots.example'},{APP_URL:'https://user:secret@bots.example'},{APP_URL:'https://bots.example/prefix'},{PUBLIC_URL:'https://localhost'},{COOKIE_SECURE:'false'},{RENDER_USE_LOCAL_DEV:'true'},{RENDER_LOCAL_DEV_URL:'http://localhost:8125'},{PORT:'4322'},{HOSTED_LOCK_WAIT_SECONDS:'301'},{DATABASE_URL:'sqlite:local.db'}])assert.throws(()=>hostedConfig({...env,...patch}));
 const child=frontendEnvironment(config,1234,{...env,PATH:'/bin',ANTHROPIC_API_KEY:'model-secret',RENDER_API_KEY:'render-secret',UNRELATED_SECRET:'secret'});
 assert.equal(child.API_PORT,'1234');assert.equal(child.HOST,'127.0.0.1');assert.equal(child.NITRO_HOST,'127.0.0.1');assert.equal(child.PORT,'4322');assert.equal(child.APP_PASSWORD,undefined);assert.equal(child.BRIDGE_SECRET,undefined);assert.equal(child.DATABASE_URL,undefined);assert.equal(child.UNRELATED_SECRET,undefined);assert(!JSON.stringify(child).includes('secret'));
});

test('optional hosted OIDC remains strict and never falls back to a configured password',()=>{
 const env={...environment(),OIDC_ISSUER:'https://identity.example',OIDC_CLIENT_ID:'bots',OIDC_ALLOWED_SUBJECT:'operator'};
 const config=hostedConfig(env);assert.equal(config.app.password,undefined);assert.equal(config.app.oidc.redirectUri,env.APP_URL+'/api/auth/callback');
 for(const key of ['OIDC_ISSUER','OIDC_CLIENT_ID','OIDC_ALLOWED_SUBJECT']){const partial={...env};delete partial[key];assert.throws(()=>hostedConfig(partial),new RegExp(key));}
});

test('execution-disabled hosted release uses the platform URL and rejects every compute entry point',async t=>{
 const env={...environment(),APP_URL:undefined,RENDER_EXTERNAL_URL:'https://assigned-app.onrender.com',WORKFLOW_SLUG:undefined,EXECUTION_ENABLED:'false'};
 const config=hostedConfig(env).app;assert.equal(config.appUrl,env.RENDER_EXTERNAL_URL);assert.equal(config.agentConfigured,false);assert.equal(config.executionEnabled,false);
 const store=await testStore(),dispatches=[];
 const app=await createApp(config,{dispatch:async(...args)=>{dispatches.push(args);return 'forbidden';},terminate:async()=>{}},store);app.activate();
 t.after(()=>app.close());const port=await listen(app.server,0),base=`http://127.0.0.1:${port}`;
 const headers={Origin:config.appUrl,'Content-Type':'application/json'};
 const login=await fetch(base+'/login',{method:'POST',headers,body:JSON.stringify({password:config.password})});assert.equal(login.status,200);
 headers.Cookie=login.headers.get('set-cookie').split(';')[0];
 const post=path=>fetch(base+path,{method:'POST',headers,body:JSON.stringify({prompt:'No compute',requestId:'disabled',action:{action:'click'},epoch:0})});
 const state=await(await fetch(base+'/api/state',{headers:{Cookie:headers.Cookie}})).json();assert.equal(state.executionEnabled,false);assert.equal(state.agentConfigured,false);
 for(const path of ['/api/bots/scout/start','/api/bots/scout/tasks','/api/bots/scout/resume','/api/bots/scout/handoff']){const response=await post(path);assert.equal(response.status,400);assert.equal((await response.json()).code,'execution_disabled');}
 assert.equal((await post('/api/desktops/00000000-0000-0000-0000-000000000000/action')).status,503);
 assert.equal((await post('/internal/tasks/00000000-0000-0000-0000-000000000000/claim')).status,503);
 assert.equal((await fetch(base+'/bridge/00000000-0000-0000-0000-000000000000/commands')).status,503);
 await store.createTask('scout','Queued before disable');await app.lab.pump('scout');assert.deepEqual(dispatches,[]);assert.deepEqual(await store.desktops(),[]);
 assert.equal((await post('/api/bots/scout/stop')).status,200);
 const bot=await fetch(base+'/api/bots',{method:'POST',headers,body:JSON.stringify({name:'Still editable',requestId:'new-disabled'})});assert.equal(bot.status,201);
 assert.equal((await fetch(base+'/api/artifacts',{method:'POST',headers,body:JSON.stringify({name:'saved.txt',content:'Files remain available',mime:'text/plain'})})).status,201);
});

test('hosted ownership wait retries only known contention, is bounded and abortable',async()=>{
 let calls=0;const signal=new AbortController().signal;
 const owned={};assert.equal(await acquireStore(async()=>{if(++calls<3)throw new Error("Another LottaBots process already owns this database");return owned;},{signal,waitMs:200,pollMs:1}),owned);assert.equal(calls,3);
 calls=0;await assert.rejects(acquireStore(async()=>{calls++;throw new Error('uncertain migration');},{signal,waitMs:200,pollMs:1}),/uncertain migration/);assert.equal(calls,1);
 await assert.rejects(acquireStore(async()=>{throw new Error("Another LottaBots process already owns this database");},{signal,waitMs:5,pollMs:1}),/ownership wait expired/);
 const abort=new AbortController();abort.abort();calls=0;await assert.rejects(acquireStore(async()=>{calls++;},{signal:abort.signal}),{name:'AbortError'});assert.equal(calls,0);
});

test('hosted gateway gates readiness and retains password sessions, guest/worker auth, binary bodies and shutdown fencing',async t=>{
 const storeKey='hosted-'+crypto.randomUUID(),store=await testStore(storeKey);let release;const ownership=new Promise(resolve=>{release=resolve;});
 const frontend=createServer((_req,res)=>{res.setHeader('Set-Cookie',['one=1; HttpOnly','two=2; HttpOnly']);res.end('frontend');});const frontendPort=await listen(frontend,0);
 const config=hostedConfig(environment());config.app.port=0;config.frontendPort=frontendPort;let app;
 const hosted=await startHosted(config,{host:'127.0.0.1',openStore:()=>ownership,createApplication:async(...args)=>(app=await createApp(...args)),startFrontend:()=>({port:frontendPort,close:async()=>{frontend.closeAllConnections();await new Promise(resolve=>frontend.close(resolve));}}),renderDeps:{dispatch:async()=> 'fixture-workflow',terminate:async()=>{}}});
 t.after(async()=>{await hosted.close();await store.close();});
 const url=`http://127.0.0.1:${hosted.server.address().port}`;
 assert.equal((await fetch(url+'/healthz')).status,503);assert.equal((await fetch(url+'/')).status,503);release(store);await hosted.ready;
 assert.equal((await fetch(url+'/healthz')).status,200);
 const page=await fetch(url+'/');assert.equal(await page.text(),'frontend');assert.equal(page.headers.getSetCookie().length,2);
 assert.deepEqual(await(await fetch(url+'/api/auth/config')).json(),{mode:'password',configured:true});
 assert.equal((await fetch(url+'/api/state')).status,401);
 const login=await fetch(url+'/login',{method:'POST',headers:{Origin:config.app.appUrl,'Content-Type':'application/json'},body:'{"password":"anything"}'});assert.equal(login.status,401);
 const headers={Origin:config.app.appUrl,'Content-Type':'application/json'};
 const body=JSON.stringify({password:config.app.password});
 assert.equal((await fetch(url+'/login',{method:'POST',headers:{...headers,Origin:'https://other.example'},body})).status,403);
 const signedIn=await fetch(url+'/login',{method:'POST',headers,body});assert.equal(signedIn.status,200);
 const setCookie=signedIn.headers.get('set-cookie');for(const flag of ['HttpOnly','SameSite=Lax','Secure'])assert.ok(setCookie.includes(flag));
 const cookie=setCookie.split(';')[0];
 assert.equal((await fetch(url+'/api/state',{headers:{Cookie:cookie}})).status,200);
 assert.equal((await fetch(url+'/api/auth/logout',{method:'POST',headers:{...headers,Cookie:cookie},body:'{}'})).status,200);
 assert.equal((await fetch(url+'/api/state',{headers:{Cookie:cookie}})).status,401);
 assert.equal((await fetch(url+'/internal/tasks/00000000-0000-0000-0000-000000000000/claim',{method:'POST'})).status,401);
 const desktop=await app.lab.start('scout');
 assert.equal((await fetch(url+`/bridge/${desktop.id}/commands`)).status,401);
 const jpeg=Buffer.from([0xff,0xd8,0x41,0x42]);const frame=await fetch(url+`/bridge/${desktop.id}/frame`,{method:'POST',headers:{Authorization:`Bearer ${desktop.token}`,'Content-Type':'image/jpeg'},body:jpeg});assert.equal(frame.status,200);assert.deepEqual(desktop.frame,jpeg);
 const task=await store.createTask('maker','Fixture task',{requestId:'hosted-shutdown'});await store.saveTask({...task,status:'running'});
 const closed=hosted.close();assert.equal(hosted.isReady(),false);await closed;assert.equal(store.closed,true);
 // A restart is the source of truth, not state left in the former process.
 const reopened=await testStore(storeKey);assert.equal((await reopened.task(task.id)).status,'interrupted');await reopened.close();
 assert.equal(app.lab.closing,true);assert.equal(desktop.stopped,true);
});

test('hosted runtime refuses readiness and worker admission after owner connection loss',async t=>{
 const store=await testStore(),config=hostedConfig(environment()).app;
 const app=await createApp(config,{dispatch:async()=> 'fixture',terminate:async()=>{}},store);const port=await listen(app.server,0);t.after(async()=>{await app.close().catch(()=>{});await store.close();});
 assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status,503);app.activate();assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status,200);
 store.failure=new Error('lost owner connection');assert.equal(app.isReady(),false);assert.equal((await fetch(`http://127.0.0.1:${port}/internal/tasks/00000000-0000-0000-0000-000000000000/claim`,{method:'POST',headers:{Authorization:`Bearer ${config.bridgeSecret}`}})).status,503);assert.throws(()=>app.activate(),/cannot become ready/);
});


test('hosted candidate waits for actual Postgres owner release without taking the lock',async t=>{
 const incumbent=await testStore(),[{schema}]=await incumbent.query('SELECT current_schema() AS schema');
 let candidate,calls=0;const abort=new AbortController(),contention=Promise.withResolvers();
 const pending=acquireStore(async()=>{calls++;try{return await Store.open(process.env.TEST_DATABASE_URL,{schema});}catch(error){
  if(error.message==="Another LottaBots process already owns this database")contention.resolve();
  throw error;
 }},{signal:abort.signal,waitMs:2000,pollMs:10});
 t.after(async()=>{abort.abort();try{await (await pending).close();}catch{}finally{await incumbent.close();}});
 // Wait for evidence of contention, not elapsed time: parallel suites can delay
 // the first database connection beyond an arbitrary owner-release timer.
 await Promise.race([contention.promise,pending.then(()=>{throw new Error('Candidate acquired the lock before owner release');})]);
 assert.equal(incumbent.closed,undefined);assert.equal((await incumbent.bots()).length,BOT_DEFAULTS.length);
 await incumbent.close();candidate=await pending;assert(calls>1);assert.equal((await candidate.bots()).length,BOT_DEFAULTS.length);
});
