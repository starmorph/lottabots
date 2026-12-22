import test from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './database.mjs';
import { Lab } from '../src/lab.ts';
import { executeBotTask } from '../src/task-worker.ts';
import { availableTools, runAgent } from '../src/agent.ts';

const answer=text=>({stop_reason:'end_turn',content:[{type:'text',text}]});
const use=(name,id,input={})=>({type:'tool_use',name,id,input});
const methods={claim:'claimRun',context:'taskContext',computer:'requestComputer',action:'taskAction',tool:'taskTool',event:'taskEvent',finish:'finishRun'};

test('reply text reaches storage before model completion and final chat keeps its identity',async t=>{
  const {store,submit,worker}=await setup(t),task=await submit();let replyId;
  await worker(task,async(_messages,_state,{onTextDelta})=>{
    await onTextDelta('Hello');
    const live=await store.task(task.id);replyId=live.partialReply.id;
    assert.equal(live.status,'running');assert.equal(live.partialReply.text,'Hello');
    assert.equal((await store.chats('scout')).filter(c=>c.kind==='assistant').length,0);
    await onTextDelta(' world');return answer('Hello world');
  });
  const replies=(await store.chats('scout')).filter(c=>c.kind==='assistant');
  assert.equal(replies.length,1);assert.equal(replies[0].id,replyId);assert.equal(replies[0].content,'Hello world');
  const events=(await store.events('scout')).filter(e=>e.kind==='activity');
  assert.deepEqual(events.map(e=>[e.phase,e.state,e.taskId]),[['thinking','started',task.id],['thinking','finished',task.id]]);
});

test('tool commentary and later answer have separate stable replies and balanced activity',async t=>{
  const {store,submit,worker}=await setup(t),task=await submit();let turn=0;
  await worker(task,async(_messages,_state,{onTextDelta})=>{
    if(turn++===0){await onTextDelta('Checking files.');return {content:[{type:'text',text:'Checking files.'},use('list_artifacts','list')]};}
    assert.equal((await store.chats('scout')).find(c=>c.kind==='assistant').content,'Checking files.');
    await onTextDelta('No files.');return answer('No files.');
  });
  const replies=(await store.chats('scout')).filter(c=>c.kind==='assistant');
  assert.deepEqual(replies.map(c=>c.content),['Checking files.','No files.']);assert.notEqual(replies[0].id,replies[1].id);
  assert.deepEqual((await store.events('scout')).filter(e=>e.phase==='tool').map(e=>[e.tool,e.state]),[['list_artifacts','started'],['list_artifacts','finished']]);
});

test('provider interruption retains partial text, marks it incomplete, and never retries',async t=>{
  const {store,submit,worker}=await setup(t),task=await submit();let calls=0;
  await assert.rejects(worker(task,async(_messages,_state,{onTextDelta})=>{
    calls++;await onTextDelta('Partial');await onTextDelta(' answer');throw new Error('Stream interrupted');
  }),/Stream interrupted/);
  assert.equal(calls,1);
  const replies=(await store.chats('scout')).filter(c=>c.kind==='assistant');
  assert.equal(replies.length,1);assert.equal(replies[0].content,'Partial answer');assert.equal(replies[0].streamState,'interrupted');
  assert.equal((await store.task(task.id)).status,'failed');
});

test('stopping mid-stream fences late text and retains only the authorized prefix',async t=>{
  const {store,lab,submit,worker}=await setup(t),task=await submit();
  await assert.rejects(worker(task,async(_messages,_state,{onTextDelta})=>{
    await onTextDelta('Before stop');await lab.pause('scout');
    await onTextDelta(' late');return answer('Before stop late');
  }),/no longer/);
  const replies=(await store.chats('scout')).filter(c=>c.kind==='assistant');
  assert.equal(replies.length,1);assert.equal(replies[0].content,'Before stop');assert.equal(replies[0].streamState,'interrupted');
});

test('activity binds authorized task and drops arbitrary tool metadata; stale reply turns are rejected',async t=>{
  const {store,lab,submit}=await setup(t),task=await submit(),identity={attemptId:task.attemptId,executionId:'worker'};
  await lab.claimRun(task.id,identity);
  await lab.taskEvent(task.id,{...identity,kind:'activity',text:'SECRET',metadata:{taskId:'other',phase:'tool',state:'started',tool:'SECRET',args:'SECRET',id:'forged'}});
  const event=(await store.events('scout')).at(-1);
  assert.equal(event.taskId,task.id);assert.equal(event.content,'');assert.notEqual(event.id,'forged');assert.equal(event.tool,undefined);assert.ok(!JSON.stringify(event).includes('SECRET'));
  for(const tool of ['list_notes','save_note','run_command','request_bot_help']){
    await lab.taskEvent(task.id,{...identity,kind:'activity',text:'PRIVATE_CONTENT',metadata:{phase:'tool',state:'started',tool,args:{content:'PRIVATE_CONTENT'},command:'PRIVATE_COMMAND'}});
    const projected=(await store.events('scout')).at(-1);
    assert.equal(projected.tool,tool);assert.equal(projected.taskId,task.id);assert.ok(!JSON.stringify(projected).includes('PRIVATE_'));
  }
  const send=(text,turn,state='streaming')=>lab.taskEvent(task.id,{...identity,kind:'reply',text,metadata:{turn,state}});
  await send('Hello',0);await assert.rejects(send('Hi',0),/rewind/);
  await send('Hello',0,'commentary');await send('',1);
  await assert.rejects(send('late',0),/stale/);
  await lab.pause('scout');await assert.rejects(send('late',1),/no longer/);
});

test('state snapshots cannot mix old chats with a newer reply turn or terminal task',async t=>{
  const {store,lab,submit}=await setup(t),task=await submit(),identity={attemptId:task.attemptId,executionId:'worker'};
  await lab.claimRun(task.id,identity);
  const send=(text,turn,state)=>lab.taskEvent(task.id,{...identity,kind:'reply',text,metadata:{turn,state}});
  await send('Checking files.',0,'streaming');
  async function race(mutation,inspect){
    const entered=Promise.withResolvers(),release=Promise.withResolvers(),original=store.workspaceHistory.bind(store);
    let gated=false,finished=false;
    store.workspaceHistory=async()=>{const rows=await original();if(rows.some(row=>row.bot.id==='scout')&&!gated){gated=true;entered.resolve();await release.promise;}return rows;};
    const snapshot=lab.state();await entered.promise;
    const write=mutation().then(()=>{finished=true;});
    await new Promise(resolve=>setImmediate(resolve));assert.equal(finished,false);
    release.resolve();const state=await snapshot;await write;store.workspaceHistory=original;
    inspect(state.bots.find(b=>b.id==='scout'));
  }
  await race(async()=>{await send('Checking files.',0,'commentary');await send('The answer',1,'streaming');},bot=>{
    assert.equal(bot.tasks[0].partialReply.turn,0);assert.equal(bot.chats.some(c=>c.kind==='assistant'),false);
  });
  await race(()=>lab.finishRun(task.id,{...identity,text:'The answer'}),bot=>{
    assert.equal(bot.tasks[0].status,'running');assert.equal(bot.tasks[0].partialReply.text,'The answer');
    assert.deepEqual(bot.chats.filter(c=>c.kind==='assistant').map(c=>c.content),['Checking files.']);
  });
  const bot=(await lab.state()).bots.find(b=>b.id==='scout');
  assert.equal(bot.tasks[0].status,'completed');assert.equal(bot.chats.at(-1).content,'The answer');
});
async function setup(t){
  const store=await testStore(),dispatches=[];
  const lab=await Lab.open(store,{agentConfigured:true,publicUrl:'https://example.test',seconds:600},{dispatch:async(...args)=>{dispatches.push(args);return 'run';},terminate:async()=>{}});
  t.after(async()=>{await lab.close();await store.close();});
  const submit=async(prompt='Hello')=>{const task=await lab.submit('scout',prompt);await lab.pump('scout');return store.task(task.id);};
  const worker=(task,modelRequest,overrides={})=>executeBotTask({taskId:task.id,attemptId:task.attemptId,modelRequest,request:(op,input)=>lab[methods[op]](task.id,input),...overrides});
  return {store,lab,dispatches,submit,worker};
}

test('plain chat and text artifacts complete without starting or observing a computer',async t=>{
  const {store,lab,dispatches,submit,worker}=await setup(t);
  const task=await submit('Draft a short note');let turns=0;
  const result=await worker(task,async(messages,state)=>{
    assert.equal(state.desktop,null);
    assert.equal(state.token,undefined);
    assert.ok(!JSON.stringify(messages).includes('"type":"image"'));
    const names=availableTools(state).map(t=>t.name);
    assert.ok(names.includes('start_computer'));
    assert.ok(!names.includes('computer')&&!names.includes('capture_screenshot'));
    return turns++?answer('Here is your note.'):{content:[use('save_artifact','save',{name:'note.md',content:'A short note.'})]};
  });
  assert.equal(result.text,'Here is your note.');
  assert.deepEqual(dispatches.map(d=>d[0]),['run-bot']);
  assert.equal(lab.sessions.size,0);
  assert.equal((await store.artifacts()).length,1);
  assert.equal((await store.task(task.id)).status,'completed');
  assert.ok((await store.chats('scout')).some(c=>c.content===result.text));
});

test('computer tools appear only after explicit startup and readiness; bundled clicks wait for observation',async t=>{
  const {store,lab,dispatches,submit,worker}=await setup(t);
  const task=await submit('Look up a current page');let turns=0,polls=0;const actions=[];
  await worker(task,async(messages,state)=>{
    if(turns++===0)return {content:[use('start_computer','start',{reason:'Need to read the live page'}),use('computer','too-early',{action:'left_click',coordinate:[10,10]})]};
    assert.ok(availableTools(state).some(t=>t.name==='computer'));
    assert.ok(JSON.stringify(messages).includes('"type":"image"'));
    const skipped=messages.flatMap(m=>m.content).find(b=>b.tool_use_id==='too-early');
    assert.equal(skipped.is_error,true);
    return answer('Read the page.');
  },{
    wait:async()=>{polls++;lab.ready(lab.desktop('scout'),Buffer.from([255,216,255,217]));},
    request:async(op,input)=>{
      if(op==='action'){
        actions.push(input.action.action);
        // Poll like the guest. Database authorization can outlast any fixed number of ticks.
        const desktop=lab.desktop('scout');
        const acknowledge=desktop.waitNext().then(cmd=>{
          assert.ok(cmd, 'Expected an authorized desktop command');
          assert.equal(cmd.action.action,'screenshot');
          desktop.ack(cmd.id,{jpeg:'YWJj'});
        });
        const [result]=await Promise.all([lab.taskAction(task.id,input),acknowledge]);
        return result;
      }
      return lab[methods[op]](task.id,input);
    },
  });
  assert.equal(polls,1);
  assert.deepEqual(actions,['screenshot']);
  assert.deepEqual(dispatches.map(d=>d[0]),['run-bot','start-workspace']);
  assert.equal((await store.task(task.id)).status,'completed');
  assert.equal(lab.desktop('scout').mode,'human');
});

test('chat ignores an existing idle computer, and its expiry does not interrupt chat',async t=>{
  const {store,lab,submit,worker}=await setup(t);
  const desktop=await lab.start('scout');lab.ready(desktop,Buffer.from([255,216]));
  const task=await submit();
  await worker(task,async(_messages,state)=>{
    assert.equal(state.desktop,null);
    desktop.expiresAt=0;await lab.tick();
    assert.equal((await store.task(task.id)).status,'running');
    return answer('Hello!');
  });
  assert.equal((await store.task(task.id)).status,'completed');
});

test('one worker claims each attempt; cancellation fences every chat-only callback and late completion',async t=>{
  const {store,lab,submit}=await setup(t),task=await submit();
  const identity={attemptId:task.attemptId,executionId:'worker'};
  await assert.rejects(lab.claimRun(task.id,{...identity,attemptId:'old'}),/stale/);
  await lab.claimRun(task.id,identity);
  await assert.rejects(lab.claimRun(task.id,identity),/already claimed/);
  await assert.rejects(lab.taskContext(task.id,{...identity,executionId:'other'}),/no longer/);
  await lab.pause('scout');
  for(const op of ['context','event','tool','action','computer'])await assert.rejects(lab[methods[op]](task.id,{...identity,kind:'agent',text:'late',name:'save_artifact',callId:'late',args:{name:'late.md',content:'late'},reason:'late',action:{action:'screenshot'}}),/no longer/);
  assert.deepEqual(await lab.finishRun(task.id,{...identity,text:'Late answer'}),{ignored:true});
  assert.equal((await store.task(task.id)).status,'interrupted');
  assert.equal((await store.artifacts()).length,0);
  assert.equal(lab.sessions.size,0);
});

test('computer startup reuses the task reservation and preserves epoch fencing',async t=>{
  const {store,lab,dispatches,submit}=await setup(t),task=await submit();
  const identity={attemptId:task.attemptId,executionId:'worker'};
  await lab.claimRun(task.id,identity);
  await assert.rejects(lab.taskAction(task.id,{...identity,epoch:0,action:{action:'screenshot'}}),/Start the computer/);
  const input={...identity,callId:'start',reason:'Browse live data'};
  const first=await lab.requestComputer(task.id,input);
  assert.equal((await lab.requestComputer(task.id,input)).id,first.id);
  assert.equal((await lab.requestComputer(task.id,{...input,callId:'second'})).id,first.id);
  assert.equal(dispatches.filter(d=>d[0]==='start-workspace').length,1);
  await assert.rejects(lab.requestComputer(task.id,{...input,reason:'Different input'}),/different input/);
  await assert.rejects(lab.taskTool(task.id,{...identity,callId:'bad-epoch',name:'list_artifacts'}),/control changed/);
  const s=lab.session(first.id);s.control('human');
  await assert.rejects(lab.taskContext(task.id,identity),/no longer controls/);
  assert.deepEqual(await lab.finishRun(task.id,{...identity,text:'Stale'}),{ignored:true});
  assert.equal((await store.task(task.id)).status,'running');
});

test('cancellation during computer dispatch stops the reserved session without launching another',async t=>{
  const {store,lab,dispatches,submit}=await setup(t),task=await submit();
  const identity={attemptId:task.attemptId,executionId:'worker'};
  await lab.claimRun(task.id,identity);
  let release,entered;
  const gate=new Promise(r=>{release=r;}),started=new Promise(r=>{entered=r;});
  lab.deps.dispatch=async(...args)=>{dispatches.push(args);entered();await gate;return 'late-run';};
  const start=lab.requestComputer(task.id,{...identity,callId:'start',reason:'Live page'});
  await started;await lab.pause('scout');release();
  await assert.rejects(start,/no longer/);
  assert.equal(lab.desktop('scout').stopped,true);
  assert.equal((await store.task(task.id)).status,'interrupted');
  await lab.tick();
  assert.equal(dispatches.filter(d=>d[0]==='start-workspace').length,1);
});

test('uncertain computer dispatch is never repeated and interrupts the task',async t=>{
  const {store,lab,submit}=await setup(t),task=await submit();
  const identity={attemptId:task.attemptId,executionId:'worker'};
  await lab.claimRun(task.id,identity);let starts=0;
  lab.deps.dispatch=async()=>{starts++;throw new Error('Lost acknowledgement');};
  const input={...identity,callId:'start',reason:'Live page'};
  await assert.rejects(lab.requestComputer(task.id,input),/uncertain/);
  await assert.rejects(lab.requestComputer(task.id,input),/no longer/);
  await lab.tick();
  assert.equal(starts,1);
  assert.equal((await store.task(task.id)).status,'interrupted');
});

test('worker does not repeat an uncertain computer request or execute a fabricated computer call',async()=>{
  const calls=[],state={mode:'agent',epoch:0,desktop:null,prompt:'Hello',enabledTools:['computer']};let turns=0;
  await executeBotTask({taskId:'task',attemptId:'attempt',request:async(op)=>{
    calls.push(op);if(op==='context')return state;if(op==='computer')throw new Error('Unknown result');return {ok:true};
  },modelRequest:async()=>turns++?answer('I could not start the computer.'):{content:[use('start_computer','start',{reason:'Read a page'})]}});
  assert.equal(calls.filter(x=>x==='computer').length,1);
  turns=0;let actions=0;
  await runAgent({getState:async()=>state,event:async()=>{},action:async()=>{actions++;},tool:async()=>{},modelRequest:async(messages)=>{
    if(turns++===0)return {content:[use('computer','fabricated',{action:'left_click',coordinate:[0,0]})]};
    assert.equal(messages.at(-1).content[0].is_error,true);return answer('Hello.');
  }});
  assert.equal(actions,0);
});
