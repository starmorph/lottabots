import {ReminderService} from '../src/reminders/service.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import pg from 'pg';
import {testTenancy} from './tenancy-database.mjs';
import {inspectTenantSetup} from '../src/tenancy/setup.ts';
import {createTenantRuntimeRole,provisionIdentity,quarantineRestoredTenancy} from '../src/tenancy/admin.ts';
import {migrateTenancy,identifier} from '../src/tenancy/schema.ts';
import {TenancyStore} from '../src/tenancy/store.ts';
import {RENDER_OKTA_ISSUER} from '../src/identity/render-okta.ts';

test('read-only setup check validates actual runtime RLS and explicit identities without taking live owner lock',async t=>{
 const f=await testTenancy(t,{issuer:RENDER_OKTA_ISSUER}),options={schema:f.schema,mode:'render-okta',clientId:'demo-client',appUrl:'https://hub.example',subject:'alice'};
 const before=await f.tenancy.listActiveWorkspaces(),report=await inspectTenantSetup(f.runtimeUrl,options);
 assert.equal(report.ok,true);assert.equal(report.liveSignInVerified,false);assert.equal(report.platformProxyVerified,false);assert.equal(report.executionInvoked,false);
 assert.equal(report.checks.find(x=>x.name==='public_callback').redirectUri,options.appUrl+'/oauth2/callback');
 assert(!JSON.stringify(report).includes(f.runtimeUrl));assert(!JSON.stringify(report).includes('alice'));
 assert.deepEqual(await f.tenancy.listActiveWorkspaces(),before);
 assert.equal((await inspectTenantSetup(f.adminUrl,options)).ok,false);
 assert.equal((await inspectTenantSetup(f.runtimeUrl,{...options,subject:'not-provisioned'})).ok,false);
 assert.equal((await inspectTenantSetup(f.runtimeUrl,{...options,appUrl:'https://localhost'})).ok,false);
 assert.equal((await inspectTenantSetup(f.runtimeUrl,{...options,mode:'unknown'})).ok,false);
 await f.admin.query(`ALTER TABLE ${identifier(f.schema)}.bot_notes NO FORCE ROW LEVEL SECURITY`);
 assert.equal((await inspectTenantSetup(f.runtimeUrl,options)).ok,false);
 await f.admin.query(`ALTER TABLE ${identifier(f.schema)}.bot_notes FORCE ROW LEVEL SECURITY`);
});

// pg_dump/pg_restore operate ONLY on databases created in this test, populated
// with synthetic canaries. No app data, real sandboxes, or hosted calls involved.
test('local pg_dump/pg_restore preserves two users, forced policies, artifacts, notes and permissions while quarantining effects',async t=>{
 const rootUrl=new URL(process.env.TEST_DATABASE_URL);
 assert(['127.0.0.1','localhost','[::1]'].includes(rootUrl.hostname),'Restore rehearsal requires a loopback PostgreSQL test server');
 const pgBin=[process.env.PG_BIN,'/opt/homebrew/opt/postgresql@15/bin','/opt/homebrew/opt/postgresql@16/bin','/usr/lib/postgresql/16/bin','/usr/lib/postgresql/15/bin'].filter(Boolean).find(dir=>existsSync(join(dir,'pg_dump'))&&existsSync(join(dir,'pg_restore')));
 assert(pgBin,'Install PostgreSQL client tools or set PG_BIN for restore rehearsal');
 const suffix=randomBytes(8).toString('hex'),sourceName=`test_restore_source_${suffix}`,targetName=`test_restore_target_${suffix}`,runtimeRole=`test_restore_role_${suffix}`,password=randomBytes(32).toString('hex'),schema='bots_private';
 const admin=new pg.Client({connectionString:rootUrl.href});await admin.connect();
 const directory=await mkdtemp(join(tmpdir(),'render-bots-restore-')),databases=[];let source,target,roleCreated=false;
 t.after(async()=>{
  await source?.close();await target?.close();
  try{for(const database of databases)await admin.query(`DROP DATABASE ${identifier(database)} WITH (FORCE)`);if(roleCreated)await admin.query(`DROP ROLE ${identifier(runtimeRole)}`);}
  finally{await admin.end();await rm(directory,{recursive:true,force:true});}
 });
 await createTenantRuntimeRole(rootUrl.href,{runtimeRole,password});roleCreated=true;
 await assert.rejects(createTenantRuntimeRole(rootUrl.href,{runtimeRole,password:randomBytes(32).toString('hex')}),/already exists/);
 for(const database of [sourceName,targetName]){await admin.query(`CREATE DATABASE ${identifier(database)}`);databases.push(database);}
 const url=(name,runtime=false)=>{const value=new URL(rootUrl);value.pathname=`/${name}`;if(runtime){value.username=runtimeRole;value.password=password;}return value.href;};
 await migrateTenancy(url(sourceName),{schema,runtimeRole});
 const scopes=[];for(const subject of ['restore-alice','restore-bob'])scopes.push(await provisionIdentity(url(sourceName),{schema,issuer:RENDER_OKTA_ISSUER,subject,displayName:subject}));
 source=await TenancyStore.open(url(sourceName,true),{schema});const fixtures=[];
 for(let index=0;index<scopes.length;index++){
  const scope=scopes[index],store=source.scopedStore(scope.workspaceId),bot=(await store.bots())[0];
  await store.saveBot({...bot,enabledTools:['handoff'],toolPolicyVersion:1,toolPolicyRevision:2});
  const task=await store.createTask(bot.id,`Synthetic private task ${index}`,{authorization:scope});
  await store.saveTask({...task,status:'running',attemptId:'old-attempt',executionId:'old-execution',recovery:{status:'ready',checkpointVersion:7}});
  const artifact=await store.saveArtifact({name:`canary-${index}.txt`,content:`Private synthetic content ${index}`,botId:bot.id,taskId:task.id});
  await store.saveReceipt(task.id,'__recovery_v1__:checkpoint',{privateMessages:[`private checkpoint ${index}`]});
  const routine={id:randomUUID(),botId:bot.id,name:'Synthetic routine',enabled:true,nextRunAt:Date.now()+1000,nextLocalTime:'future',authorization:scope};
  const note={id:randomUUID(),botId:bot.id,title:'Kept note',content:`private note ${index}`,sourceTaskId:task.id};
  await store.query('INSERT INTO routines(id,bot_id,json) VALUES ($1,$2,$3)',[routine.id,bot.id,routine]);
  await store.query('INSERT INTO bot_notes(id,bot_id,json) VALUES ($1,$2,$3)',[note.id,bot.id,note]);
  await store.saveDesktop({id:randomUUID(),botId:bot.id,token:'old-guest-token',status:'ready',sandboxId:`synthetic-source-sandbox-${index}`,stopped:false,workspaceReady:true,createdAt:1,expiresAt:9999999999999});
  const {reminder}=await new ReminderService(store,{authorization:scope}).operate(bot.id,'create',{message:`Synthetic reminder ${index}`,delaySeconds:300},{requestId:'restore-fixture'});
  fixtures.push({scope,bot,task,artifact,note,routine,reminder});
 }
 const operationId=randomUUID();
 await assert.rejects(quarantineRestoredTenancy(url(sourceName),{schema,expectedDatabase:sourceName,operationId}),/Stop the tenant app/);
 await source.close();
 async function command(binary,args,database){
  await new Promise((resolve,reject)=>{
   const child=spawn(join(pgBin,binary),args,{stdio:['ignore','ignore','pipe'],env:{PATH:process.env.PATH,PGHOST:rootUrl.hostname,PGPORT:rootUrl.port||'5432',PGUSER:decodeURIComponent(rootUrl.username),PGPASSWORD:decodeURIComponent(rootUrl.password),PGDATABASE:database,PGCONNECT_TIMEOUT:'5'}});
   child.stderr.resume();child.once('error',()=>reject(new Error(`${binary} could not start`)));child.once('exit',code=>code===0?resolve():reject(new Error(`${binary} failed; synthetic rehearsal aborted`)));
  });
 }
 const archive=join(directory,'synthetic.dump');
 await command('pg_dump',['--format=custom','--schema',schema,'--file',archive],sourceName);
 await command('pg_restore',['--exit-on-error','--dbname',targetName,archive],targetName);
 await assert.rejects(quarantineRestoredTenancy(url(targetName),{schema,expectedDatabase:sourceName,operationId}),/does not match/);
 const report=await quarantineRestoredTenancy(url(targetName),{schema,expectedDatabase:targetName,operationId});
 assert.equal(report.quarantined,2);assert.equal(report.sourceSandboxReferences,2);assert.equal(report.sourceResourcesTouched,false);
 assert.equal((await quarantineRestoredTenancy(url(targetName),{schema,expectedDatabase:targetName,operationId})).quarantined,0);
 target=await TenancyStore.open(url(targetName,true),{schema});source=await TenancyStore.open(url(sourceName,true),{schema});
 for(let index=0;index<fixtures.length;index++){
  const f=fixtures[index],store=target.scopedStore(f.scope.workspaceId),original=source.scopedStore(f.scope.workspaceId);
  const identity=await target.resolveIdentity({issuer:RENDER_OKTA_ISSUER,subject:index?'restore-bob':'restore-alice'});
  assert.equal(identity.workspaceId,f.scope.workspaceId);assert.equal(identity.authorizationVersion,f.scope.authorizationVersion+1);
  await assert.rejects(target.assertMembership(f.scope),/denied/);await target.assertMembership(identity);
  const task=await store.task(f.task.id);assert.equal(task.status,'interrupted');assert.equal(task.attemptId,null);assert.equal(task.executionId,null);assert.equal(task.recovery.status,'quarantined');assert.equal(task.recovery.checkpointVersion,7);assert.equal(task.restoreQuarantined,true);
  assert.equal((await original.task(f.task.id)).status,'running');assert.equal((await original.task(f.task.id)).restoreQuarantined,undefined);
  const desktop=(await store.desktops())[0];assert.equal(desktop.sandboxId,null);assert.equal(desktop.restoreSourceSandboxId,`synthetic-source-sandbox-${index}`);assert.equal(desktop.stopped,true);assert.notEqual(desktop.token,'old-guest-token');
  assert.equal((await store.artifact(f.artifact.id,true)).content.toString(),`Private synthetic content ${index}`);
  assert.equal((await store.bot(f.bot.id)).paused,true);assert.deepEqual((await store.bot(f.bot.id)).enabledTools,['handoff']);
  assert.deepEqual((await store.query('SELECT json FROM bot_notes WHERE id=$1',[f.note.id]))[0].json,f.note);
  assert.equal((await store.query('SELECT json FROM routines WHERE id=$1',[f.routine.id]))[0].json.enabled,false);
  assert.equal((await store.query('SELECT status FROM reminders WHERE id=$1',[f.reminder.id]))[0].status,'cancelled');
  assert.equal((await original.query('SELECT status FROM reminders WHERE id=$1',[f.reminder.id]))[0].status,'pending');
  assert.deepEqual(await store.receipt(f.task.id,'__recovery_v1__:checkpoint'),{privateMessages:[`private checkpoint ${index}`]});
  const other=fixtures[1-index];await assert.rejects(store.artifact(other.artifact.id,true),/not found/);await assert.rejects(store.task(other.task.id),/not found/);
  assert.deepEqual(await store.query('SELECT json FROM bot_notes WHERE id=$1',[other.note.id]),[]);
 }
 const raw=new pg.Client({connectionString:url(targetName,true),options:`-c search_path=${schema},pg_catalog`});await raw.connect();try{assert.equal((await raw.query('SELECT * FROM bots')).rowCount,0);await assert.rejects(raw.query('TRUNCATE bots'));await assert.rejects(raw.query('UPDATE tenant_memberships SET active=false'));}finally{await raw.end();}
 assert.equal((await inspectTenantSetup(url(targetName,true),{schema,mode:'render-okta',clientId:'demo-client',appUrl:'https://bots.example'})).ok,true);
});
