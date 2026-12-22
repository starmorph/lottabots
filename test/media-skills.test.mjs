import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { mediaBlocks, validateUploadMedia } from '../src/media.ts';
import { runAgent,trimImages,availableTools } from '../src/agent.ts';
import { testStore } from './database.mjs';
import { Lab } from '../src/lab.ts';
import { bundledSkills,normalizeInstall,validateSkillFiles } from '../src/skills/catalog.ts';
import { executeSkill, SkillExecutionError } from '../src/skills/runner.ts';
const png=()=>sharp({create:{width:4,height:3,channels:3,background:'#ff0000'}}).png().toBuffer();
const skill=(name='my-skill')=>({name,files:{'SKILL.md':Buffer.from(`---\nname: ${name}\ndescription: Test skill\n---\nRead references/help.txt.`).toString('base64'),'references/help.txt':Buffer.from('Helpful text').toString('base64')}});
async function setup(t){
 const store=await testStore(),dispatches=[];
 const lab=await Lab.open(store,{agentConfigured:true,publicUrl:'https://example.test',seconds:600},{dispatch:async(...args)=>{dispatches.push(args);return 'run';},terminate:async()=>{}});
 t.after(async()=>{await lab.close();await store.close();});
 const task=await lab.submit('scout','Use a skill');await lab.pump('scout');
 const identity={attemptId:(await store.task(task.id)).attemptId,executionId:'test-worker'};await lab.claimRun(task.id,identity);
 return {store,lab,task,identity,dispatches};
}
test('media fully decodes images, rejects forged/corrupt input, and validates unencrypted PDF pages',async()=>{
 const bytes=await png();
 assert.equal(await validateUploadMedia('red.png','application/octet-stream',bytes),'image/png');
 const blocks=await mediaBlocks({name:'red.png',mime:'image/png',content:bytes});
 assert.equal(blocks[0].type,'image');
 const info=await sharp(Buffer.from(blocks[0].source.data,'base64')).metadata();assert.equal(info.width,4);
 await assert.rejects(mediaBlocks({name:'fake.png',mime:'image/png',content:Buffer.from('not an image')}),/signature/);
 await assert.rejects(mediaBlocks({name:'broken.png',mime:'image/png',content:bytes.subarray(0,24)}),/decode/);
 const pdf=await PDFDocument.create();pdf.addPage([100,100]);
 assert.equal((await mediaBlocks({name:'doc.pdf',mime:'application/pdf',content:Buffer.from(await pdf.save())}))[0].type,'document');
 for(let i=0;i<100;i++)pdf.addPage([100,100]);
 await assert.rejects(mediaBlocks({name:'long.pdf',mime:'application/pdf',content:Buffer.from(await pdf.save())}),/1–100 pages/);
 assert.match((await mediaBlocks({name:'sheet.xlsx',mime:'application/octet-stream',content:Buffer.from('zip')}))[0].text,/not supported/);
});
test('attached image pixels reach the model with no computer, and image trimming preserves initial attachments',async t=>{
 const {store,lab,identity}=await setup(t);
 await lab.pause('scout');
 const image=await store.saveArtifact({name:'red.png',mime:'image/png',content:await png()});
 const task=await lab.submit('scout','What color?',{artifactIds:[image.id]});await lab.pump('scout');
 const id={...identity,attemptId:(await store.task(task.id)).attemptId};await lab.claimRun(task.id,id);
 const result=await runAgent({getState:()=>lab.taskContext(task.id,id),event:async()=>{},action:()=>assert.fail('No computer'),tool:input=>lab.taskTool(task.id,{...id,...input}),modelRequest:async messages=>{
  const block=messages[0].content.find(b=>b.type==='image');assert.ok(block?.source.data);return {stop_reason:'end_turn',content:[{type:'text',text:'Red'}]};
 }});
 assert.equal(result,'Red');assert.equal(lab.sessions.size,0);
 const messages=[{role:'user',content:Array.from({length:8},()=>({type:'image',source:{data:'pixels'}}))}];
 assert.equal(trimImages(messages)[0].content.filter(b=>b.type==='image').length,8);
});
test('all existing and new bots have the canonical Render catalog without allocating a sandbox',async t=>{
 const {store,lab}=await setup(t);
 assert.equal(bundledSkills.length,22);
 for(const bot of await store.bots())assert.equal((await store.skills(bot.id)).filter(s=>s.bundled).length,22);
 const created=await store.createBot({name:'New bot'},'new-bot');assert.equal((await store.skills(created.id)).length,22);
 assert.equal(lab.sessions.size,0);
 assert.equal(availableTools({}).some(t=>t.name==='install_skill'),false);
 assert.ok(availableTools({enabledTools:['skills_install']}).some(t=>t.name==='install_skill'));
});
test('skill source and exported file validation rejects credentials, paths, collisions and duplicates',()=>{
 assert.deepEqual(normalizeInstall({source:'owner/repo'}),{source:'owner/repo',skills:['*']});
 for(const source of ['--global','/etc/passwd','https://user:secret@github.com/a/b','https://github.com/a/b?token=secret','http://localhost:8000/skills'])assert.throws(()=>normalizeInstall({source}));
 for(const path of ['../secret','/absolute','a/../../bad','.env'])assert.throws(()=>validateSkillFiles([{...skill(),files:{...skill().files,[path]:'eA=='}}]));
 assert.throws(()=>validateSkillFiles([skill(),skill()]),/duplicate/);
 assert.throws(()=>validateSkillFiles([skill('render-deploy')],{installed:true}),/bundled/);
});
test('skill installs reuse the bot sandbox, persist per bot, and starting its computer allocates no second sandbox',async t=>{
 const {store,lab,task,identity,dispatches}=await setup(t);
 const input={...identity,callId:'install-one',name:'install_skill',args:{source:'owner/repo'}};
 await lab.skillStart(task.id,input);
 await lab.requestWorkspace(task.id,{...identity,callId:input.callId,reason:'Install requested skills'});
 const s=lab.desktop('scout');s.sandboxId='sbx-test';s.workspaceReady=true;s.status='idle';
 const context=await lab.taskContext(task.id,identity);assert.equal(context.desktop,null);assert.equal(context.workspace.id,s.id);
 const payload=await lab.skillInput(task.id,input);assert.equal(payload.sandboxId,s.sandboxId);
 const result=await lab.skillFinish(task.id,{...input,skills:[skill()]});assert.equal(result.skills[0].source,'owner/repo');
 assert.equal((await store.skills('scout')).length,23);assert.equal((await store.skills('maker')).length,22);
 assert.deepEqual(await lab.skillStart(task.id,input),{completed:true,result});
 await assert.rejects(lab.skillStart(task.id,{...input,args:{source:'other/repo'}}),/different inputs/);
 await lab.requestComputer(task.id,{...identity,callId:'computer',reason:'Need browser now'});
 assert.equal(lab.desktop('scout').id,s.id);assert.equal(s.computerRequested,true);
 assert.equal(dispatches.filter(d=>d[0]==='start-workspace').length,1);
 await lab.stop(s);
 const next=await lab.submit('scout','Read my installed skill');await lab.pump('scout');
 const nextIdentity={...identity,attemptId:(await store.task(next.id)).attemptId};await lab.claimRun(next.id,nextIdentity);
 const read=await lab.taskTool(next.id,{...nextIdentity,epoch:0,callId:'read',name:'read_skill',args:{name:'my-skill',path:'references/help.txt'}});
 assert.equal(read.content,'Helpful text');assert.equal(lab.sessions.size,1);
});
test('cancelled skill commands cannot persist files and prevent new work until completion is acknowledged',async t=>{
 const {store,lab,task,identity}=await setup(t);
 const input={...identity,callId:'install',name:'install_skill',args:{source:'owner/repo'}};
 await lab.skillStart(task.id,input);await lab.requestWorkspace(task.id,{...identity,callId:input.callId,reason:'Skill install'});
 const s=lab.desktop('scout');s.workspaceReady=true;
 await lab.skillInput(task.id,input);await lab.pause('scout');
 const next=await lab.submit('scout','New work');await lab.pump('scout');assert.equal((await store.task(next.id)).status,'queued');
 assert.deepEqual(await lab.skillFinish(task.id,{...input,skills:[skill()]}),{ignored:true});
 assert.equal((await store.skills('scout')).length,22);
 await lab.pump('scout');assert.equal((await store.task(next.id)).status,'dispatching');
});
test('skill runner passes commands as data and never uploads host provider credentials or retries exec',async()=>{
 const uploads=[],commands=[];
 const client={upload:async(...args)=>uploads.push(args),exec:async(_id,command)=>{commands.push(command);return (async function*(){yield {type:'exit',exit_code:0};})();},download:async()=>({data:Buffer.from('{"stdout":"OK","outputs":[]}')})};
 const payload={sandboxId:'sbx-owned',operation:{name:'run_skill',args:{skill:'my-skill',command:'echo "$RENDER_API_KEY"'},executionId:'private-worker'},skills:[skill()],attachments:[]};
 await executeSkill({sandboxes:client,payload,callId:'safe-call'});
 assert.equal(commands.length,1);assert.ok(!commands[0].includes('RENDER_API_KEY'));
 const config=JSON.parse(uploads.find(([,path])=>path.endsWith('.json'))[2]);assert.equal(config.operation.executionId,undefined);assert.deepEqual(Object.keys(config).sort(),['attachments','operation','skills']);
 client.exec=async()=>{commands.push('uncertain');throw new Error('Dropped connection');};
 await assert.rejects(executeSkill({sandboxes:client,payload,callId:'next'}),error=>error instanceof SkillExecutionError&&error.stage==='command dispatch'&&!error.stack.includes('Dropped'));assert.equal(commands.length,2);
});

test('skill runner preserves safe failure stages without exposing upstream details or retrying',async()=>{
 for(const stage of ['input upload','command dispatch','command stream','command exit','result download','result validation']){
  let uploads=0,execs=0,downloads=0;
  const upstream=()=>Object.assign(new Error('SECRET upstream URL and credential'),{statusCode:503});
  const client={upload:async()=>{uploads++;if(stage==='input upload')throw upstream();},
   exec:async()=>{execs++;if(stage==='command dispatch')throw upstream();return(async function*(){if(stage==='command stream')throw upstream();yield{type:'exit',exit_code:stage==='command exit'?137:0};})();},
   download:async()=>{downloads++;if(stage==='result download')throw upstream();return{data:Buffer.from('SECRET invalid JSON')};}};
  await assert.rejects(executeSkill({sandboxes:client,callId:'probe',payload:{sandboxId:'test',operation:{name:'run_skill',args:{command:'printf ok'}},skills:[],attachments:[]}}),error=>{
   assert.equal(error.stage,stage);assert.equal(error.code,'skill_execution_uncertain');assert.doesNotMatch(error.stack,/SECRET/);assert.equal(error.cause,undefined);
   if(stage==='command exit')assert.equal(error.exitCode,137);
   if(stage==='result download')assert.equal(error.exitCode,0);
   return true;
  });
  assert.equal(uploads,stage==='input upload'?1:4);assert.ok(execs<=1);assert.ok(downloads<=1);
 }
});

test('uncertain skill failure survives activity cleanup and ends the task without another model turn',async t=>{
 const {store,lab,task}=await setup(t);await lab.pause('scout');
 const next=await lab.submit('scout','Use a skill');await lab.pump('scout');
 const {executeBotTask}=await import('../src/task-worker.ts');let modelCalls=0,execs=0;
 const methods={claim:'claimRun',context:'taskContext',event:'taskEvent','usage-v2':'taskEvent',tool:'taskTool',workspace:'requestWorkspace','skill-start':'skillStart','skill-input':'skillInput','skill-finish':'skillFinish','skill-result-v1':'skillFinish',finish:'finishRun'};
 await assert.rejects(executeBotTask({taskId:next.id,attemptId:(await store.task(next.id)).attemptId,
  request:(op,input)=>op==='recovery-v2'?lab.taskRecovery(next.id,input,{deliveryVersion:2}):lab[methods[op]](next.id,input),
  wait:async()=>{const s=lab.desktop('scout');s.workspaceReady=true;s.sandboxId='sbx-test';s.status='idle';},
  skillExecutor:async()=>{execs++;throw new SkillExecutionError('result download',{exitCode:0,httpStatus:503});},
  modelRequest:async()=>{modelCalls++;return {content:[{type:'tool_use',id:'failed-skill',name:'run_skill',input:{skill:'render-workflows',command:'printf ok'}}]};},
 }),error=>error instanceof SkillExecutionError&&error.stage==='result download');
 assert.equal(modelCalls,1);assert.equal(execs,1);assert.equal((await store.task(next.id)).status,'interrupted');
 assert.match((await store.task(next.id)).result,/result download/);
 const op=await store.skillOperation(next.id,'failed-skill');assert.equal(op.status,'interrupted');assert.deepEqual(op.failure,{stage:'result download',exitCode:0,httpStatus:503});
 assert.equal((await store.bot('scout')).paused,true);
});

test('late uncertain skill completion cannot pause a replacement task',async t=>{
 const {store,lab,task,identity}=await setup(t);
 const input={...identity,callId:'old-install',name:'install_skill',args:{source:'owner/repo'}};
 await lab.skillStart(task.id,input);await lab.requestWorkspace(task.id,{...identity,callId:input.callId,reason:'Install'});
 const s=lab.desktop('scout');s.workspaceReady=true;await lab.skillInput(task.id,input);
 await lab.pause('scout');await lab.stop(s,false);s.skillBusy=null;
 const newer=await lab.submit('scout','New task');await lab.pump('scout');
 assert.deepEqual(await lab.skillFinish(task.id,{...input,uncertain:true}),{ignored:true});
 assert.equal((await store.task(newer.id)).status,'dispatching');assert.equal((await store.bot('scout')).paused,false);
});

test('installed skills survive closing and reopening the database without leaking to another bot',async()=>{
 const key=crypto.randomUUID();let store=await testStore(key);
 const saved=await store.installSkills('scout',[skill()],{source:'owner/repo@pinned',cliVersion:'1.7.6'});
 await store.close();store=await testStore(key);
 try{
  assert.deepEqual((await store.skills('scout')).find(s=>s.name==='my-skill'),saved[0]);
  assert.equal((await store.skills('maker')).some(s=>s.name==='my-skill'),false);
  assert.equal(Buffer.from((await store.skills('scout',true)).find(s=>s.name==='my-skill').files['references/help.txt'],'base64').toString(),'Helpful text');
 }finally{await store.close();}
});

test('plain code files are readable without a browser MIME and aggregate PDF page limits are enforced',async()=>{
 assert.equal(await validateUploadMedia('example.py','application/octet-stream',Buffer.from('print(42)')),'text/plain');
 assert.match((await mediaBlocks({name:'example.py',mime:'application/octet-stream',content:Buffer.from('print(42)')}))[0].text,/print\(42\)/);
 const {assertModelMediaBudget}=await import('../src/media.ts');
 const pdf=await PDFDocument.create();for(let i=0;i<60;i++)pdf.addPage([100,100]);
 const blocks=await mediaBlocks({name:'pages.pdf',mime:'application/pdf',content:Buffer.from(await pdf.save())});
 await assert.rejects(assertModelMediaBudget([{role:'user',content:[...blocks,...blocks]}]),/100-page total/);
});

test('worker installs then runs a skill in one bot sandbox without opening its computer',async t=>{
 const {store,lab,task,dispatches}=await setup(t);await lab.pause('scout');
 const next=await lab.submit('scout','Install and use a skill');await lab.pump('scout');
 const {executeBotTask}=await import('../src/task-worker.ts');let turns=0;const sandboxIds=[];
 const methods={claim:'claimRun',context:'taskContext',event:'taskEvent','usage-v2':'taskEvent',tool:'taskTool',workspace:'requestWorkspace','skill-start':'skillStart','skill-input':'skillInput','skill-finish':'skillFinish','skill-result-v1':'skillFinish',finish:'finishRun'};
 await executeBotTask({taskId:next.id,attemptId:(await store.task(next.id)).attemptId,
  request:(op,input)=>op==='recovery-v2'?lab.taskRecovery(next.id,input,{deliveryVersion:2}):lab[methods[op]](next.id,input),
  wait:async()=>{const s=lab.desktop('scout');s.workspaceReady=true;s.sandboxId='sbx-same';s.status='idle';},
  skillExecutor:async({payload})=>{sandboxIds.push(payload.sandboxId);return payload.operation.name==='install_skill'?{skills:[skill()]}:{stdout:'Done',outputs:[{name:'result.txt',mime:'text/plain',base64:Buffer.from('Skill output').toString('base64')}]};},
  modelRequest:async(_messages,state)=>{
   assert.equal(state.desktop,null);
   if(turns++===0)return {content:[{type:'tool_use',id:'install',name:'install_skill',input:{source:'owner/repo'}}]};
   if(turns===2){assert.ok(state.skills.some(s=>s.name==='my-skill'));return {content:[{type:'tool_use',id:'run',name:'run_skill',input:{skill:'my-skill',command:'printf result > outputs/result.txt'}}]};}
   return {stop_reason:'end_turn',content:[{type:'text',text:'Installed and ran the skill.'}]};
  },
 });
 assert.deepEqual(sandboxIds,['sbx-same','sbx-same']);assert.equal(dispatches.filter(d=>d[0]==='start-workspace').length,1);
 assert.equal((await store.task(next.id)).status,'completed');assert.equal((await store.artifacts()).length,1);
 assert.equal(lab.desktop('scout').computerRequested,false);
});

test('HTTP uploads reject forged images and retain decoded image/PDF MIME for model use',async t=>{
 const {createApp}=await import('../src/server.ts'),{once}=await import('node:events');
 const store=await testStore(),config={port:0,password:'a-long-test-password',bridgeSecret:'b'.repeat(40),agentConfigured:true,seconds:600};
 const app=await createApp(config,{dispatch:async()=>assert.fail('Upload must not allocate compute'),terminate:async()=>{}},store);
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');config.port=app.server.address().port;
 t.after(async()=>{await app.close();await store.close();});
 const base=`http://127.0.0.1:${config.port}`;
 const post=(path,data,cookie='')=>fetch(base+path,{method:'POST',headers:{Origin:base,'Content-Type':'application/json',Cookie:cookie},body:JSON.stringify(data)});
 const login=await post('/login',{password:config.password}),cookie=login.headers.get('set-cookie').split(';')[0];
 const invalid=await post('/api/artifacts',{name:'fake.png',mime:'image/png',base64:Buffer.from('not png').toString('base64')},cookie);assert.equal(invalid.status,400);
 const valid=await post('/api/artifacts',{name:'real.png',mime:'application/octet-stream',base64:(await png()).toString('base64')},cookie);assert.equal(valid.status,201);assert.equal((await valid.json()).mime,'image/png');
 assert.equal((await store.artifacts()).length,1);assert.equal(app.lab.sessions.size,0);
});

test('a skill task reuses an existing computer sandbox without implicitly gaining computer tools',async t=>{
 const {lab,task,identity,dispatches}=await setup(t);
 const s=await lab.start('scout');lab.ready(s,Buffer.from([255,216]));s.workspaceReady=true;
 await lab.skillStart(task.id,{...identity,callId:'workspace',name:'install_skill',args:{source:'owner/repo'}});
 await lab.requestWorkspace(task.id,{...identity,callId:'workspace',reason:'Run a skill'});
 assert.equal((await lab.taskContext(task.id,identity)).desktop,null);
 await assert.rejects(lab.taskAction(task.id,{...identity,epoch:s.epoch,action:{action:'screenshot'}}),/Start the computer/);
 await assert.rejects(lab.taskTool(task.id,{...identity,epoch:s.epoch,callId:'capture',name:'capture_screenshot'}),/No recent desktop/);
 await lab.requestComputer(task.id,{...identity,callId:'computer',reason:'Need the browser now'});
 assert.equal((await lab.taskContext(task.id,identity)).desktop.id,s.id);
 assert.equal(dispatches.filter(d=>d[0]==='start-workspace').length,1);
});

test('skill descriptions parse folded, literal and quoted YAML and bundled descriptions are meaningful',async()=>{
 const {skillSummary}=await import('../src/skills/catalog.ts');
 const fixtures=[['>-\n  Deploy an application\n  and verify its health.','Deploy an application and verify its health.'],['|\n  First line.\n  Second line.','First line.\nSecond line.'],['"Quoted: a useful description"','Quoted: a useful description']];
 for(const [yaml,expected] of fixtures){
  const item={name:'example',files:{'SKILL.md':Buffer.from(`---\nname: example\ndescription: ${yaml}\n---\nBody`).toString('base64')}};
  const [validated]=validateSkillFiles([item]);assert.equal(skillSummary(validated).description,expected);
 }
 for(const skill of bundledSkills){const description=skillSummary(skill).description;assert.ok(description.length>20,`${skill.name}: ${description}`);assert.ok(!/^[>|][-+]?\s*$/.test(description));}
 const alias={name:'alias',files:{'SKILL.md':Buffer.from('---\nname: &value example\ndescription: *value\n---\nBody').toString('base64')}};
 assert.throws(()=>validateSkillFiles([alias]),/frontmatter/);
});
