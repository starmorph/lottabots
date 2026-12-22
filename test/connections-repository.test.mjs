import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { testStore } from './database.mjs';
import { ConnectionRepository, connectionMetadata } from '../src/connections/repository.ts';

const record=()=>({id:'connection-one',pluginId:'custom-mcp',definitionId:'custom',name:'Example',endpoint:'https://example.com/mcp',authProfile:'oauth',createdAt:1,version:1,status:'not_connected',tools:[]});
const hash=createHash('sha256').update('input').digest('hex');

test('connection metadata strictly excludes credential and executable fields',()=>{
  for(const key of ['accessToken','access_token','refresh_token','id_token','clientSecret','authorizationCode','pkceVerifier','unexpected'])
    assert.throws(()=>connectionMetadata({...record(),[key]:'secret-canary'}),/non-secret/);
  assert.throws(()=>connectionMetadata({...record(),tools:[{name:'x',description:'tool',effect:'read',inputSchema:{type:'object'},validateInput:()=>true}]}),/non-secret/);
  assert.throws(()=>connectionMetadata({...record(),endpoint:'https://example.com/mcp?token=secret'}),/public HTTPS/);
  assert.throws(()=>connectionMetadata({...record(),tools:[{name:'x',description:'tool',effect:'read',inputSchema:{type:'object',default:()=>{}}}]}),/JSON values/);
  assert.deepEqual(connectionMetadata({...record(),scopes:['read','offline_access','read']} ).scopes,['read']);
});

test('connection repository retains metadata and explicit grants independently of model profiles',async()=>{
  const store=await testStore(),repo=await new ConnectionRepository(store).init();
  await repo.install({id:'custom-mcp',version:'1.0.0'});
  await repo.saveConnection(record());
  const first=await repo.grant('connection-one','scout',{tools:['search'],allowWrites:false});
  const second=await repo.grant('connection-one','scout',{tools:[],allowWrites:false});
  assert.equal(first.version,1);assert.equal(second.version,2);
  assert.deepEqual((await repo.botGrants('scout'))[0].tools,[]);
  assert.deepEqual(await repo.botGrants('maker'),[]);
  assert.equal((await repo.connection('connection-one')).version,3);
  await store.updateBotProfile('scout',{name:'Renamed',instructions:''});
  const restarted=await new ConnectionRepository(store).init();
  assert.deepEqual(await restarted.listInstallations(),[{id:'custom-mcp',version:'1.0.0'}]);
  assert.deepEqual(await restarted.grants('connection-one'),[second]);
  await assert.rejects(repo.install({id:'bad',version:'1',token:'secret'}),/non-secret/);
  await assert.rejects(repo.grant('connection-one','missing',{tools:[],allowWrites:true}),/Bot not found/);
  await assert.rejects(repo.saveConnection({...record(),access_token:'secret-canary'}),/non-secret/);
  const [{snapshot}]=await store.query("SELECT json_agg(json)::text AS snapshot FROM connections");
  assert.ok(!snapshot.includes('secret-canary'));
});

test('connector dispatch reservation deduplicates and never replays pending or uncertain effects',async()=>{
  const store=await testStore(),repo=await new ConnectionRepository(store).init();
  const input={taskId:'task',callId:'call',connectionId:'connection-one',inputHash:hash};
  const reservations=await Promise.all(Array.from({length:5},()=>repo.reserveOperation(input)));
  assert.equal(reservations.filter(r=>r.fresh).length,1);
  assert.equal(reservations.filter(r=>!r.fresh&&r.state==='pending').length,4);
  await new ConnectionRepository(store).init();
  const old=await repo.reserveOperation({...input,inputHash:'a'.repeat(64)});
  assert.equal(old.state,'unknown');assert.equal(old.inputHash,hash);assert.equal(old.connectionId,input.connectionId);
  await repo.finishOperation('task','call','completed',{ok:true});
  assert.equal((await repo.reserveOperation(input)).state,'unknown');
  const next={...input,callId:'call-two'};
  assert.deepEqual(await repo.reserveOperation(next),{fresh:true});
  await repo.finishOperation('task','call-two','completed',{content:[{type:'text',text:'done'}]});
  await repo.finishOperation('task','call-two','unknown',null);
  const completed=await repo.reserveOperation(next);
  assert.equal(completed.state,'completed');assert.equal(completed.result.content[0].text,'done');
});
