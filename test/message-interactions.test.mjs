import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {testStore} from './database.mjs';
import {testTenancy} from './tenancy-database.mjs';
import {Lab} from '../src/lab.ts';
import {executeBotTask} from '../src/task-worker.ts';
import {createApp} from '../src/server.ts';
import {QUICK_REACTIONS} from '../shared/contracts/reactions.ts';
import {normalizeReaction} from '../shared/contracts/message.ts';

test('reactions accept one Unicode emoji including modifiers, flags and joined families',()=>{
  for(const emoji of ['👍','👍🏽','❤️','👨‍👩‍👧‍👦','🇫🇷','1️⃣'])assert.equal(normalizeReaction(emoji),emoji);
  for(const invalid of ['',null,'A','<script>','👍👍','👍 text','x'.repeat(100)])assert.throws(()=>normalizeReaction(invalid),/one emoji/);
});

test('reactions are persisted, idempotent, bounded and scoped to a saved message',async()=>{
  const store=await testStore(),message=await store.chat('scout','assistant','A useful answer.');
  await store.setReaction('scout',message.id,'👍',true);await store.setReaction('scout',message.id,'👍',true);
  await Promise.all(['❤️','👀'].map(emoji=>store.setReaction('scout',message.id,emoji,true)));
  assert.deepEqual((await store.chatMessage('scout',message.id)).reactions,['👍','❤️','👀']);
  await store.setReaction('scout',message.id,'👍',false);await store.setReaction('scout',message.id,'👍',false);
  assert.deepEqual((await store.chats('scout')).at(-1).reactions,['❤️','👀']);
  assert.deepEqual(await store.tasks(),[]);
  await assert.rejects(store.setReaction('maker',message.id,'👍',true),/not found/);
  await assert.rejects(store.setReaction('scout','reply-unsaved-0','👍',true),/not found/);
  await assert.rejects(store.setReaction('scout',message.id,'👍','true'),/boolean/);
  const system=await store.chat('scout','system','Private activity');
  await assert.rejects(store.setReaction('scout',system.id,'👍',true),/cannot receive/);
  const own=await store.chat('scout','user','My own message');
  await assert.rejects(store.setReaction('scout',own.id,'👍',true),/cannot receive/);
  const emojis=['👍','👎','😂','😮','😢','🎉','🚀','✅','🔥','💯','🙌','🙏','💡','🤔','😊','👏','🤝','💪'];
  for(const emoji of emojis)await store.setReaction('scout',message.id,emoji,true);
  await assert.rejects(store.setReaction('scout',message.id,'⭐',true),/too many/);
  assert.equal((await store.chatMessage('scout',message.id)).reactions.length,20);
});

test('all shared quick reactions survive storage and can be toggled off',async()=>{
  const store=await testStore(),message=await store.chat('scout','assistant','Cross-client reactions.');
  for(const {emoji} of QUICK_REACTIONS)await store.setReaction('scout',message.id,emoji,true);
  assert.deepEqual((await store.chatMessage('scout',message.id)).reactions,QUICK_REACTIONS.map(({emoji})=>emoji));
  for(const {emoji} of QUICK_REACTIONS)await store.setReaction('scout',message.id,emoji,false);
  assert.deepEqual((await store.chatMessage('scout',message.id)).reactions,[]);
});

test('replies snapshot the server message and cannot quote another bot or fabricate content',async()=>{
  const store=await testStore(),source=await store.chat('scout','assistant','Original '.repeat(1000));
  const task=await store.createTask('scout','Explain this',{replyToId:source.id,requestId:'reply'});
  assert.deepEqual(task.replyTo,{id:source.id,kind:'assistant',content:source.content.slice(0,6000)});
  assert.equal(task.prompt,'Explain this');assert.deepEqual((await store.chats('scout')).at(-1).replyTo,task.replyTo);
  const replay=await store.createTask('scout','Changed',{replyToId:'forged',requestId:'reply'});
  assert.equal(replay.id,task.id);assert.deepEqual(replay.replyTo,task.replyTo);
  await assert.rejects(store.createTask('maker','Quote this',{replyToId:source.id}),/not found/);
  await assert.rejects(store.createTask('scout','Fake',{replyToId:'fake'}),/not found/);
  const own=await store.chat('scout','user','My own message');
  await assert.rejects(store.createTask('scout','Reply to myself',{replyToId:own.id}),/cannot be quoted/);
  assert.equal((await store.tasks()).length,1);
});

test('quote and reaction context reach the model without dispatching work on reaction',async t=>{
  const store=await testStore();let dispatches=0;
  const lab=await Lab.open(store,{agentConfigured:true,publicUrl:'https://example.test',seconds:600},{dispatch:async()=>{dispatches++;return 'run';},terminate:async()=>{}});
  t.after(()=>lab.close());
  const source=await store.chat('scout','assistant','The original answer');await store.setReaction('scout',source.id,'👍🏽',true);
  assert.equal(dispatches,0);
  const task=await lab.submit('scout','Explain why',{replyToId:source.id});await lab.pump('scout');
  const dispatched=await store.task(task.id),methods={claim:'claimRun',context:'taskContext',event:'taskEvent',finish:'finishRun'};
  await executeBotTask({taskId:task.id,attemptId:dispatched.attemptId,request:(op,input)=>lab[methods[op]](task.id,input),modelRequest:async(messages,state)=>{
    assert.deepEqual(state.history.find(m=>m.content==='The original answer').reactions,['👍🏽']);
    const prompt=messages[0].content[0].text;
    assert.match(prompt,/The user is replying to this saved message/);assert.ok(prompt.includes(source.id));assert.ok(prompt.includes('👍🏽'));
    return {stop_reason:'end_turn',content:[{type:'text',text:'Here is why.'}]};
  }});
  assert.equal(dispatches,1);assert.equal(lab.sessions.size,0);
});

test('HTTP reactions require login and same-origin JSON and replies ignore forged snapshot fields',async t=>{
  const store=await testStore(),config={port:0,password:'fixture-password',bridgeSecret:'b'.repeat(40),publicUrl:'https://example.test',seconds:600,agentConfigured:true};let dispatches=0;
  const app=await createApp(config,{dispatch:async()=>{dispatches++;return 'run';},terminate:async()=>{}},store);
  t.after(()=>app.close());app.server.listen(0,'127.0.0.1');await once(app.server,'listening');config.port=app.server.address().port;
  const base=`http://127.0.0.1:${config.port}`;
  const post=(path,input,headers={})=>fetch(base+path,{method:'POST',headers:{Origin:base,'Content-Type':'application/json',...headers},body:JSON.stringify(input)});
  const source=await store.chat('scout','assistant','Actual quote'),path=`/api/bots/scout/messages/${source.id}/reactions`;
  assert.equal((await post(path,{emoji:'👍',active:true})).status,401);
  const login=await post('/login',{password:config.password}),Cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await post(path,{emoji:'👍',active:true},{Cookie,Origin:'https://evil.test'})).status,403);
  const reaction=await post(path,{emoji:'👍',active:true},{Cookie});assert.equal(reaction.status,200);assert.deepEqual((await reaction.json()).reactions,['👍']);
  assert.equal(dispatches,0);assert.deepEqual(await store.tasks(),[]);
  assert.equal((await post(path,{emoji:'not emoji',active:true},{Cookie})).status,400);
  assert.equal((await post(`/api/bots/maker/messages/${source.id}/reactions`,{emoji:'👍',active:true},{Cookie})).status,400);
  const response=await post('/api/bots/scout/tasks',{prompt:'Explain',replyToId:source.id,replyTo:{content:'forged'}},{Cookie});
  assert.equal(response.status,202);assert.equal((await response.json()).replyTo.content,'Actual quote');
});

test('tenant row security prevents foreign message reactions and quotes',async t=>{
  const {A,B,a,b}=await testTenancy(t),botA=(await A.bots())[0],botB=(await B.bots())[0];
  const message=await B.chat(botB.id,'assistant','PRIVATE_B_CONTEXT');
  await assert.rejects(A.chatMessage(botB.id,message.id),/not found/);
  await assert.rejects(A.setReaction(botB.id,message.id,'👍',true),/not found/);
  await assert.rejects(A.createTask(botA.id,'Quote foreign',{replyToId:message.id,authorization:a}),/not found/);
  await B.setReaction(botB.id,message.id,'👍',true);
  const own=await B.createTask(botB.id,'Own quote',{replyToId:message.id,authorization:b});assert.equal(own.replyTo.content,'PRIVATE_B_CONTEXT');
  assert.equal(JSON.stringify(await A.tasks()).includes('PRIVATE_B_CONTEXT'),false);
});
