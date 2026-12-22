import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {testTenancy} from './tenancy-database.mjs';
import {hostedConfig} from '../src/hosted/config.ts';
import {startHosted,listen} from '../src/hosted.ts';

test('hosted private startup reopens the runtime role, reconciles revoked owners and never replays their work',async t=>{
  let hosted;t.after(()=>hosted?.close());
  const f=await testTenancy(t),bot=(await f.stores[0].bots())[0];
  const task=await f.stores[0].createTask(bot.id,'Do not replay',{authorization:f.scopes[0],requestId:'startup'});
  const id=randomUUID();await f.stores[0].saveDesktop({id,botId:bot.id,token:'old-guest-capability',status:'ready',sandboxId:'sbx-ownedfixture',stopped:false,createdAt:Date.now(),expiresAt:Date.now()+60000});
  await f.revoke(f.scopes[0]);await f.tenancy.close();
  const frontend=createServer((_req,res)=>res.end('frontend'));
  const frontendPort=await listen(frontend,0);t.after(()=>{frontend.closeAllConnections();frontend.close();});
  const config=hostedConfig({MULTI_USER:'true',DATABASE_URL:f.runtimeUrl,DATABASE_SCHEMA:f.schema,APP_URL:'https://bots.example',BRIDGE_SECRET:'b'.repeat(40),WORKFLOW_SLUG:'test',OIDC_ISSUER:'https://identity.example',OIDC_CLIENT_ID:'bots'});
  config.app.port=0;const terminated=[],dispatches=[];
  hosted=await startHosted(config,{host:'127.0.0.1',startFrontend:()=>({port:frontendPort,close:async()=>{frontend.closeAllConnections();await new Promise(resolve=>frontend.close(resolve));}}),renderDeps:{terminate:async id=>terminated.push(id),dispatch:async(...args)=>{dispatches.push(args);return 'must-not-dispatch';}}});
  await hosted.ready;assert.equal(hosted.isReady(),true);
  const base=`http://127.0.0.1:${hosted.server.address().port}`;
  assert.equal((await fetch(base+'/healthz')).status,200);
  assert.equal((await fetch(base+'/api/state')).status,401);
  assert.deepEqual(await(await fetch(base+'/api/auth/config')).json(),{mode:'oidc',configured:true});
  assert.deepEqual(terminated,['sbx-ownedfixture']);assert.deepEqual(dispatches,[]);
  const rows=(await f.admin.query(`SELECT json FROM ${f.schema}.tasks WHERE id=$1`,[task.id])).rows;
  assert.equal(rows[0].json.status,'cancelled');
  // Revoked/old guest routing never gains access after restart.
  assert.equal((await fetch(base+`/workspaces/${f.scopes[0].workspaceId}/bridge/${id}/commands`,{headers:{Authorization:'Bearer old-guest-capability'}})).status,401);
  await hosted.close();assert.equal(hosted.isReady(),false);
});
