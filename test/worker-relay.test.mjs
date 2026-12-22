import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {relay} from '../src/worker-relay.ts';
import {workspacePrefix,workspaceSecret} from '../src/tenancy/capability.ts';

test('worker relay binds credentials to workspace/version and never follows redirected mutations',async t=>{
  const scope={userId:`usr_${randomUUID()}`,workspaceId:`ws_${randomUUID()}`,authorizationVersion:1},secret='fixture-root-worker-secret';
  const requests=[];let redirect=true;
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push({path:req.url,authorization:req.headers.authorization,body:Buffer.concat(chunks).toString()});
    if(redirect){res.writeHead(307,{Location:'/unexpected-destination'});res.end();}
    else{res.setHeader('Content-Type','application/json');res.end('{"ok":true}');}
  });
  t.after(()=>{server.closeAllConnections();server.close();});server.listen(0,'127.0.0.1');await once(server,'listening');
  const env={RELAY_URL:`http://127.0.0.1:${server.address().port}`,BRIDGE_SECRET:secret},taskId=randomUUID();
  await assert.rejects(relay(`tasks/${taskId}`,'claim',{attemptId:'attempt'},scope,{env}));
  assert.equal(requests.length,1);assert.equal(requests[0].path,workspacePrefix(scope)+`/internal/tasks/${taskId}/claim`);
  assert.equal(requests[0].authorization,'Bearer '+workspaceSecret(secret,scope));
  assert.notEqual(workspaceSecret(secret,scope),workspaceSecret(secret,{...scope,authorizationVersion:2}));
  redirect=false;assert.deepEqual(await relay(`tasks/${taskId}`,'context',{},scope,{env}),{ok:true});
  assert.equal(requests.length,2);assert(!requests.some(request=>request.path==='/unexpected-destination'));
});
