import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionScope,parseSession,sessionKey} from '../web/lib/session-scope.ts';
const identity=(user='a',version=1)=>({user:{id:user,label:'Workspace'},workspaceId:`workspace-${user}`,authorizationVersion:version});
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};

test('private requests carry their original identity and never browser-cache private results',async()=>{
 let request;
 const scope=createSessionScope(identity(),()=>{},async(path,options)=>{request={path,options};return Response.json({id:'same-id',owner:'a'})});
 assert.deepEqual(await scope.json('/api/state'),{id:'same-id',owner:'a'});
 assert.equal(request.options.headers.get('X-Render-Bots-Session'),sessionKey(identity()));
 assert.equal(request.options.cache,'no-store');assert.equal(request.options.credentials,'same-origin');
 assert.notEqual(sessionKey(identity()),sessionKey(identity('a',2)));
 assert.notEqual(sessionKey(identity()),sessionKey({...identity(),workspaceId:'different'}));
});

test('late replies cannot enter a new account even when fetch ignores abort and IDs match',async()=>{
 const pending=deferred();let oldSignal;
 const a=createSessionScope(identity('a'),()=>{},async(_path,options)=>{oldSignal=options.signal;return pending.promise});
 const old=a.json('/api/artifacts/same-id');a.dispose();
 const b=createSessionScope(identity('b'),()=>{},async()=>Response.json({id:'same-id',owner:'b'}));
 const result=await b.json('/api/artifacts/same-id');pending.resolve(Response.json({id:'same-id',owner:'a'}));
 await assert.rejects(old,{name:'AbortError'});assert.equal(oldSignal.aborted,true);assert.equal(result.owner,'b');
});

test('body parsing and delayed upload callbacks are fenced after disposal',async()=>{
 const body=deferred(),started=deferred();let calls=0;
 const a=createSessionScope(identity(),()=>{},async()=>{calls++;return {status:200,ok:true,json:()=>{started.resolve();return body.promise}}});
 const old=a.json('/api/state');await started.promise;a.dispose();body.resolve({owner:'a'});
 await assert.rejects(old,{name:'AbortError'});
 await assert.rejects(a.json('/api/artifacts',{base64:'old-private-file'}),{name:'AbortError'});
 assert.equal(calls,1);
});

test('401 invalidates once, aborts desktop requests, and blocks queued input',async()=>{
 let invalidations=0,signal;
 const scope=createSessionScope(identity(),()=>invalidations++,async(path,options)=>{if(path.includes('frame')){signal=options.signal;return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))}return Response.json({error:'changed'},{status:401})});
 const frame=scope.blob('/api/desktops/same-id/frame');
 await assert.rejects(scope.json('/api/state'),{status:401});
 await assert.rejects(frame,{name:'AbortError'});
 await assert.rejects(scope.json('/api/desktops/same-id/action',{epoch:1}),{name:'AbortError'});
 assert.equal(signal.aborted,true);assert.equal(invalidations,1);
});

test('identity contract fails closed',()=>{
 assert.deepEqual(parseSession(identity()),identity());
 for(const value of [null,{}, {...identity(),authorizationVersion:-1},{...identity(),workspaceId:''},{...identity(),authorizationVersion:1.5}])assert.throws(()=>parseSession(value));
});

test('explicit workspace revocation clears private state while ordinary forbidden actions do not',async()=>{
 let invalidations=0;
 const revoked=createSessionScope(identity(),()=>invalidations++,async()=>Response.json({code:'operator_denied',error:'Access removed'},{status:403}));
 await assert.rejects(revoked.json('/api/state'),{status:403});assert.equal(invalidations,1);
 await assert.rejects(revoked.json('/api/artifacts'),{name:'AbortError'});
 const forbidden=createSessionScope(identity(),()=>invalidations++,async()=>Response.json({error:'Forbidden action'},{status:403}));
 await assert.rejects(forbidden.json('/api/action'),{status:403});assert.equal(invalidations,1);forbidden.assertActive();
});
