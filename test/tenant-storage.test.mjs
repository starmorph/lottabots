import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import pg from 'pg';
import {migrateTenancy,DATA_TABLES} from '../src/tenancy/schema.ts';
import {TenancyStore} from '../src/tenancy/store.ts';
import {provisionIdentity,revokeMembership,migrateLegacyOwner,quarantineRestoredTenancy} from '../src/tenancy/admin.ts';
import {ConnectionRepository} from '../src/connections/repository.ts';
import {Store,BOT_DEFAULTS} from '../src/store.ts';
import {testTenancy} from './tenancy-database.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {reserveResult} from '../src/results/storage.ts';
import {savedSkillResult} from '../src/runtime/skill-results.ts';
import {RecoveryService} from '../src/recovery/service.ts';

const fixture=t=>testTenancy(t,{issuer:'https://id.example',subjects:['a','b']});

test('tenant runtime requires a nonowner role and identity never claims another workspace',async t=>{
 const f=await fixture(t);
 await assert.rejects(TenancyStore.open(f.adminUrl,{schema:f.schema}),/unprivileged/);
 assert.deepEqual(await f.store.resolveIdentity({issuer:'https://id.example',subject:'a'}),f.a);
 await assert.rejects(f.store.resolveIdentity({issuer:'https://other.example',subject:'a'}),/denied/);
 await assert.rejects(provisionIdentity(f.adminUrl,{schema:f.schema,issuer:'https://id.example',subject:'a'}),/already provisioned/);
 assert.equal((await f.store.listActiveWorkspaces()).length,2);
 assert.equal((await f.A.bots()).length,BOT_DEFAULTS.length);assert.equal((await f.B.bots()).length,BOT_DEFAULTS.length);
 assert(!(await f.A.bots()).some(a=>(['scout','maker','reviewer']).includes(a.id)));
 assert(!new Set((await f.A.bots()).map(b=>b.id)).has((await f.B.bots())[0].id));
 assert.throws(()=>{f.A.workspaceId=f.b.workspaceId;},TypeError);
 await assert.rejects(f.A.transaction(()=>f.B.bots()),/Cross-workspace/);
});

test('scoped Store isolates lists, guessed IDs, artifacts, parents, receipts, idempotency and connector records',async t=>{
 const f=await fixture(t),{A,B}=f,a=(await A.bots())[0],b=(await B.bots())[0];
 const ta=await A.createTask(a.id,'A task',{requestId:'same-browser-request',authorization:f.a}),tb=await B.createTask(b.id,'B task',{requestId:'same-browser-request',authorization:f.b});
 assert.notEqual(ta.id,tb.id);assert.equal((await A.tasks()).length,1);assert.equal((await B.tasks()).length,1);
 await assert.rejects(A.task(tb.id),/not found/);await assert.rejects(A.bot(b.id),/not found/);
 await assert.rejects(A.createTask(a.id,'foreign parent',{parentId:tb.id}),/not found/);
 await assert.rejects(A.saveTask({...tb,prompt:'overwrite'}),/operation failed/);assert.equal((await B.task(tb.id)).prompt,'B task');
 await assert.rejects(A.saveTask({...ta,parentId:tb.id}),/operation failed/);
 await assert.rejects(A.saveTask({...ta,authorization:f.b}),/operation failed/);
 await assert.rejects(A.chat(a.id,'handoff','foreign child',{taskId:ta.id,childTaskId:tb.id}),/operation failed/);
 await assert.rejects(A.query('INSERT INTO bots(id,json,workspace_id) VALUES ($1,$2,$3)',['forged',{id:'forged'},f.b.workspaceId]),error=>error.code==='42501'&&!error.detail&&!error.cause);
 await assert.rejects(A.createTask(a.id,'missing authorization'),/authorization must match/);
 await assert.rejects(A.createTask(a.id,'foreign authorization',{authorization:f.b}),/authorization must match/);
 const child=await A.createTask((await A.bots())[1].id,'same-user handoff',{parentId:ta.id});assert.deepEqual(child.authorization,f.a);
 await assert.rejects(A.createTask((await A.bots())[1].id,'wrong handoff',{parentId:ta.id,authorization:f.b}),/must match its parent/);
 const artifact=await B.saveArtifact({name:'private.txt',content:'B private contents',botId:b.id,taskId:tb.id});
 assert.deepEqual(await A.artifacts(),[]);await assert.rejects(A.artifact(artifact.id,true),/not found/);
 await assert.rejects(A.saveArtifact({name:'bad.txt',content:'x',botId:b.id,taskId:tb.id}),/operation failed/);
 await A.saveReceipt(ta.id,'same-call',{owner:'A'});await B.saveReceipt(tb.id,'same-call',{owner:'B'});
 assert.equal(await A.receipt(tb.id,'same-call'),null);await assert.rejects(A.saveReceipt(tb.id,'foreign-call',{}),/operation failed/);
 const ra=await new ConnectionRepository(A).init(),rb=await new ConnectionRepository(B).init();
 await ra.install({id:'common-plugin',version:'1'});await rb.install({id:'common-plugin',version:'2'});
 assert.equal((await ra.listInstallations())[0].version,'1');assert.equal((await rb.listInstallations())[0].version,'2');
 const record=id=>({id,pluginId:'common-plugin',definitionId:'public',name:id,endpoint:'https://example.com/mcp',authProfile:'none',createdAt:1,version:1,status:'connected'});
 await ra.saveConnection(record('conn-a'));await rb.saveConnection(record('conn-b'));
 await assert.rejects(ra.connection('conn-b'),/not found/);await assert.rejects(ra.grant('conn-a',b.id,{tools:[],allowWrites:false}),/not found/);
 await assert.rejects(ra.reserveOperation({taskId:tb.id,callId:'foreign',connectionId:'conn-a',inputHash:'a'.repeat(64)}),/operation failed/);
 await assert.rejects(ra.reserveOperation({taskId:ta.id,callId:'foreign-connection',connectionId:'conn-b',inputHash:'a'.repeat(64)}),/operation failed/);
});

test('actual runtime RLS rejects unscoped and foreign writes and has no DDL, control or truncate privileges',async t=>{
 const f=await fixture(t),a=(await f.A.bots())[0],b=(await f.B.bots())[0];
 const raw=new pg.Client({connectionString:f.runtimeUrl,options:`-c search_path=${f.schema},pg_catalog`});await raw.connect();t.after(()=>raw.end());
 assert.deepEqual((await raw.query('SELECT * FROM bots')).rows,[]);
 await assert.rejects(raw.query("INSERT INTO bots(id,json) VALUES ('bad','{\"id\":\"bad\"}')"));
 await raw.query('BEGIN');await raw.query("SELECT set_config('app.workspace_id',$1,true)",[f.a.workspaceId]);
 assert.equal((await raw.query('SELECT * FROM bots')).rowCount,BOT_DEFAULTS.length);
 assert.equal((await raw.query('UPDATE bots SET json=json WHERE id=$1',[b.id])).rowCount,0);
 await raw.query('COMMIT');assert.deepEqual((await raw.query('SELECT * FROM bots')).rows,[]);
 for(const statement of ['TRUNCATE bots',"UPDATE tenant_memberships SET active=false",'CREATE TABLE unsafe(id text)','ALTER TABLE bots DISABLE ROW LEVEL SECURITY'])await assert.rejects(raw.query(statement));
 await f.A.transaction(async()=>{
  await assert.rejects(f.A.query('INSERT INTO events(bot_id,json) VALUES ($1,$2)',[b.id,{}]),/operation failed/);
 }).catch(()=>{});
 assert.equal((await f.A.bot(a.id)).id,a.id);
 const tables=(await f.admin.query('SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND relname=ANY($2::text[])',[f.schema,DATA_TABLES])).rows;
 assert.equal(tables.length,DATA_TABLES.length);assert(tables.every(row=>row.relrowsecurity&&row.relforcerowsecurity));
});

test('concurrent scoped transactions and rollback cannot leak context; revocation fences admission but preserves cleanup inventory',async t=>{
 const f=await fixture(t),a=(await f.A.bots())[0],b=(await f.B.bots())[0];
 await Promise.all(Array.from({length:16},(_,index)=>(index%2?f.A:f.B).transaction(async()=>{
  const store=index%2?f.A:f.B,bot=index%2?a:b;
  await store.chat(bot.id,'user',`message-${index}`);await new Promise(resolve=>setImmediate(resolve));
  assert((await store.bots()).every(row=>row.id!== (index%2?b.id:a.id)));
 })));
 assert.equal((await f.A.chats(a.id)).length,8);assert.equal((await f.B.chats(b.id)).length,8);
 await assert.rejects(f.A.transaction(async()=>{await f.A.chat(a.id,'user','rollback');throw new Error('rollback');}),/rollback/);
 assert.equal((await f.A.chats(a.id)).length,8);
 await f.A.transaction(()=>f.store.assertMembership(f.a));
 const queued=await f.A.createTask(a.id,'revoke queued task',{authorization:f.a});
 await revokeMembership(f.adminUrl,{schema:f.schema,...f.a});
 await assert.rejects(f.store.assertMembership(f.a),/denied/);await assert.rejects(f.store.resolveIdentity({issuer:'https://id.example',subject:'a'}),/denied/);
 assert.equal((await f.store.listActiveWorkspaces()).length,1);assert.equal((await f.store.listWorkspaces()).length,2);
 assert.equal((await f.A.bots()).length,BOT_DEFAULTS.length); // trusted cleanup, never an admission grant
 assert.equal((await f.A.task(queued.id)).status,'cancelled');assert((await f.A.bots()).every(bot=>bot.paused));
 await f.B.transaction(()=>f.store.assertMembership(f.b));
 await assert.rejects(f.B.transaction(()=>f.store.assertMembership(f.a)),/denied/);
});

test('membership revocation waits for an authorized transaction and denies the next effect',async t=>{
 const f=await fixture(t),bot=(await f.A.bots())[0],entered=Promise.withResolvers(),release=Promise.withResolvers();
 const effect=f.A.transaction(async()=>{await f.store.assertMembership(f.a);entered.resolve();await release.promise;await f.A.chat(bot.id,'user','authorized before revocation');});
 await entered.promise;let revoked=false;
 const revoke=f.revoke(f.a);
 const pending=revoke.then(()=>{revoked=true;});pending.catch(()=>{});
 try{
  const key=`membership:${f.a.userId}:${f.a.workspaceId}`,deadline=Date.now()+5000;let waiting=false;
  while(Date.now()<deadline){
   waiting=(await f.admin.query(`WITH key AS (SELECT hashtextextended($1,0) AS value)
    SELECT EXISTS(SELECT 1 FROM pg_locks,key WHERE locktype='advisory' AND NOT granted
     AND classid=((key.value>>32)&4294967295)::oid AND objid=(key.value&4294967295)::oid) AS waiting`,[key])).rows[0].waiting;
   if(waiting)break;await sleep(10);
  }
  assert.equal(waiting,true,'Observed actual blocked revocation lock');assert.equal(revoked,false);
 }finally{release.resolve();await effect;await pending;}
 await assert.rejects(f.A.transaction(async()=>{await f.store.assertMembership(f.a);await f.A.chat(bot.id,'user','must not write');}),/denied/);
 assert.equal((await f.A.chats(bot.id)).length,1);
});

test('legacy migration is explicit, refuses live ownership, preserves data and fences all imported work',async t=>{
 const adminUrl=process.env.TEST_DATABASE_URL,suffix=randomBytes(8).toString('hex'),schema=`test_import_${suffix}`,sourceSchema=`test_legacy_${suffix}`,role=`tenant_import_${suffix}`,password=randomBytes(32).toString('hex');
 const admin=new pg.Client({connectionString:adminUrl});await admin.connect();await admin.query(`CREATE SCHEMA ${sourceSchema}; CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
 let legacy,tenancy;t.after(async()=>{await legacy?.close();await tenancy?.close();await admin.query(`DROP SCHEMA IF EXISTS ${sourceSchema} CASCADE; DROP SCHEMA IF EXISTS ${schema} CASCADE; DROP ROLE ${role}`);await admin.end();});
 legacy=await Store.open(adminUrl,{schema:sourceSchema});const task=await legacy.createTask('scout','legacy work',{requestId:'legacy-request'});await legacy.saveTask({...task,status:'running',attemptId:'old-attempt',executionId:'old-worker'});
 const artifact=await legacy.saveArtifact({name:'saved.txt',content:'kept',botId:'scout',taskId:task.id});
 const pushId=randomUUID();await legacy.query('INSERT INTO notification_installations(id,user_id,session_id,generation,expires_at,json) VALUES ($1,$2,$3,$4,$5,$6)',[pushId,'local','old-session','old-generation',Date.now()+3600000,{platform:'ios',token:'synthetic-old-token',preferences:{replies:true,tasks:true,reminders:true}}]);
 await legacy.query("INSERT INTO notification_outbox(id,installation_id,generation,bot_id,kind,created_at,updated_at) VALUES ('old-event',$1,'old-generation','scout','reply',1,1)",[pushId]);
 const resultIdentity={taskId:task.id,callId:'saved-command',attemptId:'old-attempt',executionId:'old-worker',sessionId:'legacy-desktop',desktopEpoch:1};
 const reservation=await reserveResult(legacy,resultIdentity), payload=JSON.stringify({stdout:'preserved completed result',exitCode:0}), digest=createHash('sha256').update(payload).digest('hex');
 await legacy.query('UPDATE result_outbox SET payload=$2,digest=$3,ready_at=clock_timestamp() WHERE id=$1',[reservation.id,payload,digest]);
 const originalResult=(await legacy.query('SELECT * FROM result_outbox WHERE id=$1',[reservation.id]))[0];
 await legacy.saveDesktop({id:'legacy-desktop',botId:'scout',token:'old-capability',status:'ready',sandboxId:'fake-sandbox',stopped:false,createdAt:1,expiresAt:2});
 await assert.rejects(migrateTenancy(adminUrl,{schema:sourceSchema,runtimeRole:role}),/Stop the app/);
 await migrateTenancy(adminUrl,{schema,runtimeRole:role});
 await assert.rejects(migrateLegacyOwner(adminUrl,{schema,sourceSchema,issuer:'https://id.example',subject:'explicit-owner'}),/Stop the legacy/);
 await legacy.close();
 await assert.rejects(migrateTenancy(adminUrl,{schema:sourceSchema,runtimeRole:role}),/automatic legacy/);
 const context=await migrateLegacyOwner(adminUrl,{schema,sourceSchema,issuer:'https://id.example',subject:'explicit-owner'});
 const runtime=new URL(adminUrl);runtime.username=role;runtime.password=password;tenancy=await TenancyStore.open(runtime.toString(),{schema});const imported=tenancy.scopedStore(context.workspaceId);
 assert((await imported.bots()).every(bot=>bot.paused));assert.equal((await imported.task(task.id)).status,'interrupted');assert.equal((await imported.task(task.id)).attemptId,null);
 assert.equal((await imported.task(task.id)).restoreQuarantined,true);assert.equal((await imported.task(task.id)).recovery.status,'quarantined');
 assert.equal((await imported.artifact(artifact.id,true)).content.toString(),'kept');
 assert.equal((await imported.query('SELECT id FROM notification_installations')).length,0);assert.equal((await imported.query('SELECT id FROM notification_outbox')).length,0);
 assert.equal((await admin.query(`SELECT id FROM ${sourceSchema}.notification_installations`)).rowCount,1,'source authority remains untouched');
 const importedResult=(await imported.query('SELECT * FROM result_outbox WHERE id=$1',[reservation.id]))[0];
 assert.equal(importedResult.payload,payload);assert.equal(importedResult.digest,digest);
 assert.deepEqual(importedResult.identity,resultIdentity);assert.deepEqual(importedResult.ready_at,originalResult.ready_at);
 assert.notEqual(importedResult.token_hash,originalResult.token_hash);
 assert.notEqual(importedResult.token_hash,createHash('sha256').update(reservation.token).digest('hex'));
 await assert.rejects(savedSkillResult.call({store:imported,config:{tenantScope:context},deps:{assertMembership:()=>tenancy.assertMembership(context)},atomic:fn=>imported.transaction(fn)},task.id,reservation.id),/quarantined/);
 await assert.rejects(new RecoveryService(imported).operate(await imported.task(task.id),{phase:'begin',key:'tool:0:0',input:{}}),/quarantined/);
 assert.deepEqual((await admin.query(`SELECT * FROM ${sourceSchema}.result_outbox WHERE id=$1`,[reservation.id])).rows[0],originalResult);
 const desktop=(await imported.desktops())[0];assert.equal(desktop.status,'cleanup-needed');assert.equal(desktop.sandboxId,'fake-sandbox');assert.notEqual(desktop.token,'old-capability');
 await tenancy.close();await assert.rejects(Store.open(adminUrl,{schema}),/legacy shared access/);await assert.rejects(migrateLegacyOwner(adminUrl,{schema,sourceSchema,issuer:'https://id.example',subject:'second-claim'}),/empty target/);
 assert.equal((await admin.query(`SELECT json FROM ${sourceSchema}.tasks WHERE id=$1`,[task.id])).rows[0].json.status,'running'); // rollback source untouched
});


test('restored tenant quarantine invalidates saved result capabilities without deleting completed output',async t=>{
 const f=await fixture(t),bot=(await f.A.bots())[0],task=await f.A.createTask(bot.id,'completed command',{authorization:f.a});
 const reservation=await reserveResult(f.A,{taskId:task.id,callId:'restore-command',attemptId:'original-attempt',executionId:'original-worker',sessionId:randomUUID(),desktopEpoch:1,authorization:f.a});
 const payload=JSON.stringify({stdout:'preserved across restore',exitCode:0}),digest=createHash('sha256').update(payload).digest('hex');
 await f.A.query('UPDATE result_outbox SET payload=$2,digest=$3,ready_at=clock_timestamp() WHERE id=$1',[reservation.id,payload,digest]);
 const before=(await f.A.query('SELECT * FROM result_outbox WHERE id=$1',[reservation.id]))[0];
 await f.tenancy.close();
 const database=(await f.admin.query('SELECT current_database() AS name')).rows[0].name,operationId=randomUUID();
 await quarantineRestoredTenancy(f.adminUrl,{schema:f.schema,expectedDatabase:database,operationId});
 const after=(await f.admin.query(`SELECT * FROM ${f.schema}.result_outbox WHERE id=$1`,[reservation.id])).rows[0];
 assert.equal(after.payload,payload);assert.equal(after.digest,digest);assert.deepEqual(after.identity,before.identity);assert.deepEqual(after.ready_at,before.ready_at);
 assert.notEqual(after.token_hash,before.token_hash);
 assert.notEqual(after.token_hash,createHash('sha256').update(reservation.token).digest('hex'));
 const restoredTask=(await f.admin.query(`SELECT json FROM ${f.schema}.tasks WHERE id=$1`,[task.id])).rows[0].json;
 assert.equal(restoredTask.restoreQuarantined,true);assert.equal(restoredTask.recovery.status,'quarantined');
 await assert.rejects(new RecoveryService(f.A).operate(restoredTask,{phase:'begin',key:'tool:0:0',input:{}}),/quarantined/);
 assert.equal((await quarantineRestoredTenancy(f.adminUrl,{schema:f.schema,expectedDatabase:database,operationId})).quarantined,0);
 assert.equal((await f.admin.query(`SELECT token_hash FROM ${f.schema}.result_outbox WHERE id=$1`,[reservation.id])).rows[0].token_hash,after.token_hash);
});
