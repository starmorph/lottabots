import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { testStore } from './database.mjs';
import { Store,BOT_DEFAULTS } from '../src/store.ts';
import { migrateSqlite } from '../scripts/migrate-sqlite.ts';
import { Lab } from '../src/lab.ts';

test('Postgres waits for async transactions, rolls back partial work, and deduplicates concurrent creates',async()=>{
 const store=await testStore();
 await assert.rejects(store.transaction(async()=>{await store.createTask('scout','Must roll back');await new Promise(r=>setTimeout(r,10));throw new Error('Abort transaction');}),/Abort/);
 assert.equal((await store.tasks()).length,0);assert.equal((await store.chats('scout')).length,0);
 const tasks=await Promise.all(Array.from({length:5},()=>store.createTask('scout','One request',{requestId:'concurrent'})));
 assert.equal(new Set(tasks.map(t=>t.id)).size,1);assert.equal((await store.chats('scout')).length,1);
 const input={name:'Atlas',role:'Research',instructions:'Read sources and save findings.',enabledTools:['computer','handoff']};
 const bots=await Promise.all(Array.from({length:5},()=>store.createBot(input,'create-atlas')));
 assert.equal(new Set(bots.map(b=>b.id)).size,1);assert.equal((await store.bots()).length,BOT_DEFAULTS.length+1);
 const launches=[],lab=await Lab.open(store,{agentConfigured:true,publicUrl:'https://example.test',seconds:600},{dispatch:async(...args)=>{launches.push(args);return 'run';},terminate:async()=>{}});
 const s=await lab.start(bots[0].id);lab.ready(s,Buffer.from([255,216]));await lab.resume(bots[0].id);
 const task=await lab.submit(bots[0].id,'Use my own desktop');await Promise.all([lab.pump(bots[0].id),lab.pump(bots[0].id)]);
 assert.equal(launches.filter(a=>a[0]==='run-bot').length,1);
 const identity={attemptId:(await store.task(task.id)).attemptId,executionId:'worker'};
 await lab.claimRun(task.id,identity);
 await lab.requestComputer(task.id,{...identity,callId:'start',reason:'Test computer'});
 const inputTool={...identity,taskId:task.id,epoch:s.epoch,callId:'same-handoff',name:'handoff',args:{botId:'maker',prompt:'Read this'}};
 const children=await Promise.all([lab.taskTool(task.id,inputTool),lab.taskTool(task.id,inputTool)]);
 assert.equal(children[0].taskId,children[1].taskId);assert.equal((await store.tasks('maker')).length,1);
 await lab.close();await store.close();
});

test('database ownership prevents two relay processes from dispatching the same queue',async()=>{
 const store=await testStore();const [{schema}]=await store.query('SELECT current_schema() AS schema');
 await assert.rejects(Store.open(process.env.TEST_DATABASE_URL,{schema}),/already owns/);await store.close();
 const reopened=await Store.open(process.env.TEST_DATABASE_URL,{schema});await reopened.close();
});

test('SQLite import preserves IDs, ordering and immutable bytes; re-import is idempotent',async()=>{
 const store=await testStore(undefined,{legacyStarters:false}),dir=mkdtempSync(join(tmpdir(),'bots-migrate-')),path=join(dir,'old.sqlite');
 try{
  const sqlite=new DatabaseSync(path);sqlite.exec(`
   CREATE TABLE bots(id TEXT PRIMARY KEY,json TEXT NOT NULL);
   CREATE TABLE chats(seq INTEGER PRIMARY KEY,id TEXT,bot_id TEXT,json TEXT);
   CREATE TABLE tasks(id TEXT,bot_id TEXT,created_at INTEGER,json TEXT);
   CREATE TABLE desktops(id TEXT,bot_id TEXT,json TEXT);
   CREATE TABLE artifacts(id TEXT,created_at INTEGER,json TEXT,content BLOB);
   CREATE TABLE receipts(task_id TEXT,call_id TEXT,json TEXT);
   CREATE TABLE events(seq INTEGER PRIMARY KEY,bot_id TEXT,json TEXT);
   CREATE TABLE requests(id TEXT,task_id TEXT);`);
  for(const bot of BOT_DEFAULTS)sqlite.prepare('INSERT INTO bots VALUES (?,?)').run(bot.id,JSON.stringify({...bot,paused:false}));
  const bytes=Buffer.from([0,1,255,12,90]),meta={id:'file',name:'binary.dat',bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),createdAt:123,mime:'application/octet-stream'};
  sqlite.prepare('INSERT INTO artifacts VALUES (?,?,?,?)').run('file',123,JSON.stringify(meta),bytes);
  for(const seq of [3,9])sqlite.prepare('INSERT INTO chats VALUES (?,?,?,?)').run(seq,`chat-${seq}`,'scout',JSON.stringify({id:`chat-${seq}`,content:`Note ${seq}`}));
  sqlite.close();
  const unchanged=await store.bot('scout');
  await store.saveBot({...unchanged,avatar:{...unchanged.avatar,face:11}});
  await assert.rejects(migrateSqlite(path,store),/Destination bot settings have changed/);
  await store.saveBot(unchanged);
  for(const kind of ['user','assistant','system']) {
   const extra=await store.chat('scout',kind,'Actual conversation must prevent import');
   await store.saveBot(unchanged); // Isolate the chat guard from read-position changes.
   await assert.rejects(migrateSqlite(path,store),/Destination contains app data/);
   assert.equal((await store.chats('onboarding')).length,1,'failed import preserves the seeded welcome');
   await store.query('DELETE FROM chats WHERE id=$1',[extra.id]);
  }
  const report=await migrateSqlite(path,store);assert.equal(report.counts.chats,2);assert.equal(report.counts.artifacts,1);
  assert.deepEqual((await store.artifact('file',true)).content,bytes);
  assert.deepEqual((await store.chats('scout')).map(c=>c.id),['chat-3','chat-9']);
  assert.equal((await migrateSqlite(path,store)).alreadyImported,true);
  await store.chat('scout','user','After migration');assert.equal((await store.chats('scout')).at(-1).content,'After migration');
  const changed=new DatabaseSync(path);changed.prepare('UPDATE artifacts SET content=?').run(Buffer.from('wrong'));changed.close();
  await assert.rejects(migrateSqlite(path,store),/source changed/);
 }finally{await store.close();rmSync(dir,{recursive:true,force:true});}
});
