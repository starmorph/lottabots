import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {hostedConfig} from '../src/hosted/config.ts';
import {routinesEnabled} from '../src/routines/config.ts';
import {createApp} from '../src/server.ts';
import {executeBotTask} from '../src/task-worker.ts';
import {testStore} from './database.mjs';

const environment={DATABASE_URL:'postgresql://db.example/bots',APP_URL:'https://bots.example',BRIDGE_SECRET:'b'.repeat(40),WORKFLOW_SLUG:'bots',APP_PASSWORD:'fixture-password-long',AGENT_CONFIGURED:'true'};
test('hosted and local routine activation defaults on with a validated off switch',()=>{
 assert.equal(routinesEnabled({}),true);
 assert.equal(routinesEnabled({ROUTINES_ENABLED:'false'}),false);
 assert.equal(hostedConfig(environment).app.routinesEnabled,true);
 assert.equal(hostedConfig({...environment,ROUTINES_ENABLED:'false'}).app.routinesEnabled,false);
 for(const value of ['yes','0',''])assert.throws(()=>hostedConfig({...environment,ROUTINES_ENABLED:value}),/ROUTINES_ENABLED/);
});

test('hosted timer launches a saved routine without a budget adapter and the normal worker completes it once',async t=>{
 const store=await testStore();let now=Date.parse('2026-11-10T08:00:00Z');const dispatches=[];
 const config=hostedConfig(environment).app;
 const app=await createApp(config,{routineNow:()=>now,dispatch:async(...args)=>{dispatches.push(args);return 'fixture-run';},terminate:async()=>{}},store);
 t.after(()=>app.close());app.activate();
 const {routine}=await app.lab.routines.operate('scout','create',{name:'Ping',prompt:'Say ping',expression:'* * * * *',timeZone:'Europe/Paris'},{requestId:'activation'});
 assert.equal((await app.lab.routines.list('scout')).automaticRunsEnabled,true);
 assert.equal((await app.lab.routines.list('scout')).budget,undefined);
 now=Date.parse(routine.nextRunAt);
 const deadline=Date.now()+5000;let task;
 while(Date.now()<deadline){task=(await store.tasks())[0];if(task?.attemptId)break;await sleep(50);}
 assert.ok(task?.attemptId,'the actual app timer must dispatch the saved occurrence');
 assert.equal(task.routine.kind,'scheduled');assert.equal(task.routine.budgetReservation,undefined);
 const methods={claim:'claimRun',context:'taskContext',event:'taskEvent',tool:'taskTool',finish:'finishRun'};
 await executeBotTask({taskId:task.id,attemptId:task.attemptId,request:(op,input)=>app.lab[methods[op]](task.id,input),modelRequest:async()=>({stop_reason:'end_turn',content:[{type:'text',text:'Ping'}]})});
 assert.equal((await store.task(task.id)).status,'completed');
 await app.lab.tick();await app.lab.tick();
 assert.equal((await store.tasks()).length,1);assert.equal(dispatches.length,1);assert.equal(app.lab.sessions.size,0);
 assert.equal((await app.lab.routines.history(routine))[0].status,'completed');
});

test('disabled execution or unconfigured model keeps automatic routines off',async t=>{
 for(const patch of [{ROUTINES_ENABLED:'false'},{EXECUTION_ENABLED:'false'},{AGENT_CONFIGURED:'false'}]){
  const store=await testStore(),app=await createApp(hostedConfig({...environment,...patch}).app,{dispatch:async()=>{throw new Error('Unexpected dispatch');},terminate:async()=>{}},store);
  t.after(()=>app.close());app.activate();assert.equal(app.lab.routines.automaticRunsEnabled,false);
 }
});
