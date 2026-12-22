import test from 'node:test';
import assert from 'node:assert/strict';
import {testStore} from './database.mjs';
import {testTenancy} from './tenancy-database.mjs';
import {FileService,validateFiles} from '../src/files/service.ts';
import {Lab} from '../src/lab.ts';
import {availableTools} from '../src/agent.ts';

test('durable files preserve whitespace, fence stale edits and publish immutable copies',async()=>{
  const store=await testStore(),files=new FileService(store),task={id:null,botId:'scout'};
  const first=await files.tool(task,'write_file',{path:'notes/draft.md',content:'  first\nsecond\n',expectedVersion:null});
  assert.equal((await files.tool(task,'read_file',{path:first.path})).content,'  first\nsecond\n');
  const edited=await files.tool(task,'patch_file',{path:first.path,oldText:'second',newText:'updated',expectedVersion:first.version});
  await assert.rejects(files.tool(task,'write_file',{path:first.path,content:'stale',expectedVersion:first.version}),/changed/);
  await assert.rejects(files.tool(task,'patch_file',{path:first.path,oldText:'missing',newText:'x',expectedVersion:edited.version}),/exactly once/);
  const matches=await files.tool(task,'search_files',{query:'UPDATED'});assert.equal(matches.matches[0].line,2);
  const published=await files.tool(task,'publish_file',{path:first.path});
  const moved=await files.tool(task,'move_file',{path:first.path,to:'final.md',expectedVersion:edited.version});
  await assert.rejects(files.get('maker',moved.path),/not found/);
  const snapshot=await files.snapshot('scout');await new FileService(store).replace('scout',snapshot);
  assert.equal((await files.get('scout',moved.path)).json.version,moved.version);
  await files.tool(task,'delete_file',{path:moved.path,expectedVersion:moved.version});
  assert.equal((await files.list('scout')).files.length,0);
  assert.equal((await store.artifact(published.id,true)).content.toString(),'  first\nupdated\n');
  const imported=await files.tool(task,'import_file',{path:'restored.md',artifactId:published.id,expectedVersion:null});assert.equal(imported.bytes,16);
});
test('invalid paths and oversized snapshots fail without replacing existing files',async()=>{
  for(const path of ['/tmp/a','../a','a/../b','.env','a/.ssh/key','a\\b','a//b'])assert.throws(()=>validateFiles([{path,base64:''}]),/path/);
  assert.throws(()=>validateFiles([{path:'a',base64:''},{path:'a/b',base64:''}]),/Conflicting/);
  const store=await testStore(),files=new FileService(store);await files.write('scout','keep.txt',Buffer.from('keep'),null);
  await assert.rejects(files.replace('scout',[{path:'bad',base64:'!'}]),/Invalid/);
  assert.equal((await files.get('scout','keep.txt')).content.toString(),'keep');
});
test('file rows are isolated by tenant as well as bot',async t=>{
  const db=await testTenancy(t),[a]=await db.A.bots(),[b]=await db.B.bots();
  const A=new FileService(db.A),B=new FileService(db.B);await A.write(a.id,'private.txt',Buffer.from('private'),null);
  assert.deepEqual((await B.list(b.id)).files,[]);await assert.rejects(B.get(a.id,'private.txt'),/not found/);
  assert.deepEqual(await db.B.query('SELECT * FROM bot_files WHERE bot_id=$1',[a.id]),[]);
});
test('file tools use task permissions, receipts and sandbox checkpoints without starting compute',async t=>{
  const store=await testStore(),bot=await store.createBot({name:'Files',enabledTools:['files','skills_run']},'files');
  const lab=await Lab.open(store,{agentConfigured:true,seconds:600,publicUrl:'https://example.test'},{dispatch:async()=> 'run',terminate:async()=>{}});t.after(()=>lab.close());
  const task=await lab.submit(bot.id,'Work with files');await lab.pump(bot.id);const queued=await store.task(task.id),identity={attemptId:queued.attemptId,executionId:'worker'};await lab.claimRun(task.id,identity);
  const call={...identity,name:'write_file',args:{path:'a.txt',content:'hello',expectedVersion:null},callId:'write',epoch:0};
  const result=await lab.taskTool(task.id,call);assert.deepEqual(await lab.taskTool(task.id,call),result);assert.equal(lab.sessions.size,0);
  await assert.rejects(lab.taskTool(task.id,{...call,args:{...call.args,content:'different'}}),/input changed/);
  assert.ok(availableTools(await lab.taskContext(task.id,identity)).some(t=>t.name==='search_files'));
  const skill=(await store.skills(bot.id))[0].name;
  await lab.skillStart(task.id,{...identity,name:'run_skill',args:{skill,command:'echo hello'},callId:'run'});
  await lab.requestWorkspace(task.id,{...identity,callId:'run',reason:'Work'});const s=lab.desktop(bot.id);s.workspaceReady=true;s.sandboxId='fixture';
  const payload=await lab.skillInput(task.id,{...identity,callId:'run'});assert.deepEqual(payload.files,[{path:'a.txt',base64:Buffer.from('hello').toString('base64')}]);
  await lab.skillFinish(task.id,{...identity,callId:'run',outputs:[],stdout:'done',files:[{path:'a.txt',base64:Buffer.from('after command').toString('base64')}]});
  assert.equal((await lab.files.get(bot.id,'a.txt')).content.toString(),'after command');
  await lab.updateBotProfile(bot.id,{name:bot.name,enabledTools:[],expectedToolPolicyRevision:1});
  await assert.rejects(lab.taskTool(task.id,{...call,callId:'late'}),/no longer owns|not enabled/);
});

test('document calls publish once; page reads release the DB lock and discard revoked results',async t=>{
  const store=await testStore(),bot=await store.createBot({name:'Research',enabledTools:['documents','web_read']},'research');
  let release,started;const began=new Promise(resolve=>{started=resolve;});
  const lab=await Lab.open(store,{agentConfigured:true,seconds:600},{dispatch:async()=> 'run',terminate:async()=>{},webRead:{fetch:async()=>{started();await new Promise(resolve=>{release=resolve;});return new Response('Remote text',{headers:{'content-type':'text/plain'}});}}});t.after(()=>lab.close());
  const submitted=await lab.submit(bot.id,'Research');await lab.pump(bot.id);const task=await store.task(submitted.id),identity={attemptId:task.attemptId,executionId:'worker'};await lab.claimRun(task.id,identity);
  const call={...identity,name:'create_document',args:{name:'report.docx',format:'docx',title:'Report',paragraphs:['Useful information']},callId:'doc',epoch:0};
  const [a,b]=await Promise.all([lab.taskTool(task.id,call),lab.taskTool(task.id,call)]);assert.equal(a.document.id,b.document.id);assert.equal((await store.artifacts()).length,2);
  const read=await lab.taskTool(task.id,{...identity,name:'read_document',args:{artifactId:a.document.id},callId:'read',epoch:0});assert.match(read.text,/Useful information/);
  await assert.rejects(lab.taskTool(task.id,{...identity,name:'read_document',args:{path:'private.docx'},callId:'private',epoch:0}),/not enabled/);
  const pending=lab.taskTool(task.id,{...identity,name:'read_webpage',args:{url:'https://example.com/page'},callId:'page',epoch:0});
  const rejected=assert.rejects(pending,/no longer owns|not enabled/);
  await began;await lab.updateBotProfile(bot.id,{name:bot.name,enabledTools:['documents'],expectedToolPolicyRevision:1});release();await rejected;
  assert.equal(await store.receipt(task.id,'async:page'),null);assert.equal(lab.sessions.size,0);
});
