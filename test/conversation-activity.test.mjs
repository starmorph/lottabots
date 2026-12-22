import test from 'node:test';
import assert from 'node:assert/strict';
import {activeTask,conversationActivity,taskOutcome,toolLabel} from '../web/lib/conversation-activity.ts';
const task=(status='running',id='task')=>({id,status,createdAt:10,prompt:'',artifactIds:[],parentId:null});
const bot=(tasks=[task()],extra={})=>({id:'a',name:'Pip',paused:false,tasks,events:[],desktop:null,chats:[],...extra});
const event=(extra={})=>({id:'e1',time:20,kind:'activity',content:'',taskId:'task',phase:'thinking',state:'started',...extra});
test('waiting and thinking come from task state, ordinary chat never implies a computer',()=>{
 assert.equal(conversationActivity(bot([task('queued')]),[]).label,'Waiting to start');
 assert.equal(conversationActivity(bot([task('dispatching')]),[]).label,'Waiting to start');
 assert.equal(conversationActivity(bot(),[]).label,'Working');
 assert.equal(conversationActivity(bot(undefined,{events:[event()]}),[]).label,'Thinking');
 assert.equal(conversationActivity(bot([], {desktop:{status:'starting'}}),[]).label,'Starting a computer');
 assert.equal(conversationActivity(bot([]),[]),null);
});
test('only task-bound allowlisted activity produces tool labels; prose and stale events are ignored',()=>{
 const b=bot(undefined,{events:[event({taskId:'old',phase:'tool',tool:'start_computer'}),{id:'unsafe',kind:'action',content:'Team tool: sk-secret sandbox-secret'}]});
 assert.equal(conversationActivity(b,[]).label,'Working');
 b.events.push(event({phase:'tool',tool:'read_artifact'}));
 assert.equal(conversationActivity(b,[]).label,'Reading a file');
 b.events.push(event({id:'e2',phase:'tool',tool:'read_artifact',state:'finished'}));
 assert.equal(conversationActivity(b,[]).label,'Working');assert.equal(conversationActivity(b,[]).details[0].finished,true);
 assert.equal(toolLabel('private-tool-secret'),'Tool name unavailable');
 assert(!JSON.stringify(conversationActivity(b,[])).includes('sk-secret'));
});
test('terminal states resolve activity and paused tasks do not animate',()=>{
 for(const status of ['completed','failed','cancelled','interrupted'])assert.equal(conversationActivity(bot([task(status)]),[]),null);
 assert.equal(taskOutcome(task('interrupted')),'Task stopped');
 const paused=conversationActivity(bot(undefined,{paused:true}),[]);assert.equal(paused.moving,false);assert.equal(paused.state,'attention');
 assert.equal(activeTask(bot([task('queued','q'),task('running','r')])).id,'r');
});
test('handoff tracks only live children of latest completed task and stops with recipient',()=>{
 const parent=bot([task('completed')]),child=bot([{...task(),id:'child',parentId:'task'}],{id:'b',name:'Miso'});
 assert.equal(conversationActivity(parent,[parent,child]).label,'Waiting for Miso');
 child.paused=true;assert.equal(conversationActivity(parent,[parent,child]).moving,false);
 child.tasks[0].status='completed';assert.equal(conversationActivity(parent,[parent,child]),null);
 child.tasks[0].status='running';parent.tasks.push(task('completed','new'));assert.equal(conversationActivity(parent,[parent,child]),null);
});

test('streamed content is actual task text and final messages replace partials without duplication',async()=>{
 const {conversationMessages}=await import('../web/lib/conversation-messages.ts');
 const partial={id:'reply-task-0',text:'Actual streamed words',updatedAt:30,turn:0,state:'streaming'};
 const b=bot([{...task(),partialReply:partial}]);
 assert.equal(conversationMessages(b)[0].content,partial.text);
 assert.equal(conversationActivity(b,[]).label,'Replying');
 b.tasks[0].partialReply={...partial,text:'Actual streamed words, extended'};
 assert.equal(conversationMessages(b)[0].id,partial.id);
 b.chats.push({id:partial.id,kind:'assistant',content:'Final answer',taskId:'task',time:30});
 assert.equal(conversationMessages(b).length,1);assert.equal(conversationMessages(b)[0].content,'Final answer');
 b.chats=[];b.tasks[0].status='failed';assert.equal(conversationMessages(b).length,0);
 b.chats.push({id:partial.id,kind:'assistant',content:'Incomplete text',taskId:'task',time:30,streamState:'interrupted'});
 assert.equal(conversationMessages(b)[0].streamState,'interrupted');
});


test('registered notes and commands retain distinct action labels through public metadata',async()=>{
 const {activityMetadata}=await import('../src/activity.ts');
 const events=['list_notes','save_note','run_command'].flatMap((tool,index)=>['started','finished'].map(state=>event({id:`${index}-${state}`,...activityMetadata({phase:'tool',state,tool,args:{content:'PRIVATE_CONTENT'},output:'PRIVATE_OUTPUT'})})));
 const result=conversationActivity(bot(undefined,{events}),[]);
 assert.deepEqual(result.details.map(({label,finished})=>({label,finished})),[
  {label:'Reading saved notes',finished:true},
  {label:'Saving a note',finished:true},
  {label:'Running a command',finished:true},
 ]);
 assert(!JSON.stringify(result).includes('PRIVATE_'));
 assert.equal(toolLabel(),'Tool name unavailable');
});
