import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createApp} from '../src/server.ts';
import {Session} from '../src/session.ts';
import {listen} from '../src/hosted.ts';
import {testStore} from './database.mjs';
import {testTenancy} from './tenancy-database.mjs';

const config=()=>({port:0,seconds:600,publicUrl:'https://bots.example',appUrl:'https://bots.example',bridgeSecret:'b'.repeat(40),password:'handoff-password-fixture',agentConfigured:true,managedReadiness:true});
const dependencies=terminated=>({dispatch:async()=>{throw new Error('Unexpected dispatch');},terminate:async id=>{terminated.push(id);}});

async function liveDesktop(app,store){
  const task=await store.createTask('scout','Preserve confirmed running work');
  const s=app.lab.wrap(new Session(600));
  Object.assign(s,{botId:'scout',status:'ready',mode:'agent',epoch:9,sandboxId:'sandbox-live-fixture',workspaceReady:true,workspaceClaimed:true,workerClaim:'desktop-execution',agentClaim:'agent-execution',agentBusy:true,activeTaskId:task.id,createdForTaskId:task.id,desktopRunId:'desktop-workflow',skillBusy:{taskId:task.id,callId:'skill-call'},manualDraining:true});
  app.lab.sessions.set(s.id,s);app.lab.latest.set(s.botId,s.id);
  await store.saveDesktop(s);
  await store.saveTask({...task,status:'running',attemptId:'attempt-fixture',executionId:'agent-execution',sessionId:s.id,desktopEpoch:9,startedAt:Date.now(),executionDeadlineAt:Date.now()+300000});
  return {task:await store.task(task.id),s};
}

test('tenant shutdown waits for every workspace and cleans up its server before reporting failure',async t=>{
  const {tenancy}=await testTenancy(t),settings={...config(),password:undefined,multiUser:true,secureCookies:true,oidc:{issuer:'https://identity.example',clientId:'bots',redirectUri:'https://bots.example/api/auth/callback'}};
  const app=await createApp(settings,dependencies([]),tenancy);t.after(()=>app.close().catch(()=>{}));
  await listen(app.server,0);
  let release,started;
  const delayed=new Promise(resolve=>{release=resolve;}),startedClosing=new Promise(resolve=>{started=resolve;});
  app.apps.set('failing',{close:async()=>{throw new Error('Workspace cleanup failed');}});
  app.apps.set('delayed',{close:async()=>{started();await delayed;}});
  let settled=false;
  const closing=app.close();void closing.then(()=>{settled=true;},()=>{settled=true;});
  await startedClosing;await new Promise(resolve=>setImmediate(resolve));
  assert.equal(settled,false);assert.equal(app.server.listening,true);assert.equal(app.apps.size,2);
  release();await assert.rejects(closing,error=>error instanceof AggregateError && /Tenant runtime shutdown failed/.test(error.message));
  assert.equal(app.server.listening,false);assert.equal(app.apps.size,0);
});

test('workspace shutdown drains the lab and closes HTTP even when connector cleanup fails',async t=>{
  const store=await testStore(),app=await createApp(config(),dependencies([]),store);t.after(async()=>{await app.close().catch(()=>{});await store.close();});
  await listen(app.server,0);let drained=false;
  const closeConnections=app.connections.close.bind(app.connections);
  app.connections.close=()=>{closeConnections();throw new Error('Connector cleanup failed');};
  const closeLab=app.lab.close.bind(app.lab);app.lab.close=async()=>{await closeLab();drained=true;};
  await assert.rejects(app.close(),error=>error instanceof AggregateError && /Runtime shutdown failed/.test(error.message));
  assert.equal(drained,true);assert.equal(app.server.listening,false);
});

test('cold replacement interrupts work, invalidates cookies and worker claims, and cleans recorded sandboxes',async t=>{
 const key=randomUUID(),terminated=[],settings=config(),deps=dependencies(terminated);
 let store=await testStore(key),app=await createApp(settings,deps,store);
 t.after(async()=>{await app.close();await store.close();});
 app.activate();const port=await listen(app.server,0);
 const login=await fetch(`http://127.0.0.1:${port}/login`,{method:'POST',headers:{Origin:settings.appUrl,'Content-Type':'application/json'},body:JSON.stringify({password:settings.password})});
 const cookie=login.headers.get('set-cookie').split(';')[0];
 const {task,s}=await liveDesktop(app,store);
 await app.close();await store.close();
 assert.ok(terminated.includes(s.sandboxId));
 store=await testStore(key);app=await createApp(settings,deps,store);
 await app.lab.reconcile();app.activate();const nextPort=await listen(app.server,0);
 assert.equal((await store.task(task.id)).status,'interrupted');
 assert.equal((await store.bot(task.botId)).paused,true);
 assert.equal((await fetch(`http://127.0.0.1:${nextPort}/api/state`,{headers:{Cookie:cookie}})).status,401);
 await assert.rejects(app.lab.authorizeRun(task.id,{attemptId:task.attemptId,executionId:task.executionId}),/no longer owns/);
 assert.equal(app.lab.desktop(task.botId).stopped,true);
});

test('interruption is durable before a stuck dispatch drains during shutdown',async t=>{
 const store=await testStore(),release=Promise.withResolvers(),entered=Promise.withResolvers();
 const app=await createApp(config(),{dispatch:async()=>{entered.resolve();await release.promise;return 'late-workflow';},terminate:async()=>{}},store);
 t.after(async()=>{release.resolve();await app.close();await store.close();});
 const task=await app.lab.submit('scout','Delayed dispatch');
 const pumping=app.lab.pump('scout');await entered.promise;
 const closing=app.close();
 // Read through the serialized store until shutdown's interruption transaction commits.
 for(let i=0;i<50 && (await store.task(task.id)).status!=='interrupted';i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal((await store.task(task.id)).status,'interrupted');
 assert.equal(app.isReady(),false);
 release.resolve();await pumping;await closing;
 assert.equal((await store.task(task.id)).workflowId,'late-workflow');
 assert.equal((await store.task(task.id)).status,'interrupted');
});
