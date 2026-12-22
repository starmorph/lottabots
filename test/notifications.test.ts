import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { testStore, testTenancy } from './helpers/model-database.ts';
import { NotificationService } from '../src/notifications/service.ts';
import { notificationRegistration, validatePushEndpoint } from '../src/notifications/registration.ts';
import { enqueueNotification } from '../src/notifications/events.ts';
import { createNotificationTransport, type PushOutcome, type NotificationTransport } from '../src/notifications/transport.ts';
import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPayload, type NotificationRegistration } from '../shared/contracts/notifications.ts';
import type { OperatorSession } from '../src/runtime-types.ts';
import { ReminderService } from '../src/reminders/service.ts';

const session = (overrides:Partial<OperatorSession> = {}):OperatorSession => ({id:randomUUID(),expiresAt:Date.now()+3600_000,...overrides});
const registration:NotificationRegistration={platform:'ios',token:'a'.repeat(64),environment:'sandbox',preferences:{...DEFAULT_NOTIFICATION_PREFERENCES}};
function fixtureTransport(outcome:PushOutcome='sent') {
  const delivered:NotificationPayload[]=[];
  const transport:NotificationTransport={
    configuration:()=>({webPushPublicKey:'test',webPushAvailable:true,apnsAvailable:true,preferences:{...DEFAULT_NOTIFICATION_PREFERENCES},unavailableReason:null}),
    send:async (_registration,payload)=>{delivered.push(payload);return outcome;},
  };
  return {transport,delivered};
}

test('notification registration validates platform, preferences, keys and known public push origins',()=>{
  assert.deepEqual(notificationRegistration(registration),registration);
  assert.equal(validatePushEndpoint('https://fcm.googleapis.com/fcm/send/token'),'https://fcm.googleapis.com/fcm/send/token');
  for(const url of ['http://fcm.googleapis.com/x','https://localhost/x','https://127.0.0.1/x','https://fcm.googleapis.com.evil.test/x','https://fcm.googleapis.com:8443/x','https://user:secret@fcm.googleapis.com/x','https://fcm.googleapis.com/x#fragment']) assert.throws(()=>validatePushEndpoint(url));
  for(const input of [{...registration,token:'bad'},{...registration,environment:'other'},{...registration,preferences:{replies:true}},{...registration,topic:'forged'}]) assert.throws(()=>notificationRegistration(input));
  assert.equal(createNotificationTransport({}).configuration().apnsAvailable,false);
  assert.equal(createNotificationTransport({}).configuration().webPushPublicKey,null);
});

test('outbox and message commit atomically; replay cannot duplicate notification',async t=>{
  const store=await testStore(t),{transport,delivered}=fixtureTransport(),service=new NotificationService(store,transport,'https://bots.example');
  const user=session(),id=randomUUID();await service.register(id,registration,user);
  await assert.rejects(store.transaction(async()=>{await store.chat('scout','assistant','Private reply');throw new Error('rollback');}));
  assert.equal((await store.query('SELECT * FROM notification_outbox')).length,0);
  const chat=await store.chat('scout','assistant','Private reply');
  await store.transaction(()=>enqueueNotification(store,{id:`chat:${chat.id}`,botId:'scout',kind:'reply'}));
  await service.tick();await service.tick();assert.equal(delivered.length,1);
  assert.equal(delivered[0].installationId,id);assert.equal(delivered[0].serverOrigin,'https://bots.example');
  assert.ok(!JSON.stringify(delivered).includes('Private reply'));
  assert.equal((await service.get(id,user))?.enabled,true);
  assert.ok(!JSON.stringify(await service.get(id,user)).includes(registration.token!));
});

test('presence suppresses viewed bot only on that installation and expires',async t=>{
  const store=await testStore(t),{transport,delivered}=fixtureTransport(),service=new NotificationService(store,transport,'https://bots.example');
  const user=session(),a=randomUUID(),b=randomUUID();
  await service.register(a,registration,user);await service.register(b,{...registration,token:'b'.repeat(64)},user);
  await service.presence(a,user,true,'scout');await store.chat('scout','assistant','Reply');await service.tick();
  assert.deepEqual(delivered.map(x=>x.installationId),[b]);
  await store.query('UPDATE notification_presence SET expires_at=0');
  await store.chat('scout','assistant','Later reply');await service.tick();assert.equal(delivered.length,3);
});

test('completed root task coalesces final reply; streaming commentary and child task do not alert',async t=>{
  const store=await testStore(t),{transport,delivered}=fixtureTransport(),service=new NotificationService(store,transport,'https://bots.example');
  await service.register(randomUUID(),registration,session());
  const task=await store.createTask('scout','Test');await store.saveTask({...task,status:'running'});
  await store.chat('scout','assistant','Working',{taskId:task.id,streamState:'complete'});
  await service.tick();assert.equal(delivered.length,0);
  await store.finishTask(task.id,'completed','Final reply');await store.finishTask(task.id,'completed','Final reply');await service.tick();
  assert.deepEqual(delivered.map(x=>x.kind),['reply']);
  const parent=await store.createTask('scout','Parent');const child=await store.createTask('maker','Child',{parentId:parent.id});await store.saveTask({...child,status:'running'});
  await store.finishTask(child.id,'completed','Child reply');await service.tick();assert.equal(delivered.length,1);
});

test('task preference still alerts when replies disabled and failed task uses generic failure',async t=>{
  const store=await testStore(t),{transport,delivered}=fixtureTransport(),service=new NotificationService(store,transport,'https://bots.example');
  await service.register(randomUUID(),{...registration,preferences:{replies:false,tasks:true,reminders:true}},session());
  for(const status of ['completed','failed']) {const task=await store.createTask('scout','Test');await store.saveTask({...task,status:'running'});await store.finishTask(task.id,status,'Private output');}
  await service.tick();assert.deepEqual(delivered.map(x=>x.kind),['task-completed','task-failed']);
});

test('reminder delivery and push enqueue atomically and do not depend on task execution',async t=>{
  const store=await testStore(t),{transport,delivered}=fixtureTransport(),service=new NotificationService(store,transport,'https://bots.example');
  await service.register(randomUUID(),registration,session());
  let now=Date.now();const reminders=new ReminderService(store,{now:()=>now});
  await reminders.operate('scout','create',{message:'Private reminder',delaySeconds:30,timeZone:'Europe/Paris'},{requestId:'reminder'});
  now+=31000;await reminders.tick();await reminders.tick();await service.tick();
  assert.deepEqual(delivered.map(x=>x.kind),['reminder']);assert.ok(!JSON.stringify(delivered).includes('Private reminder'));
});

test('unknown delivery is never retried; invalid tokens remove pending registrations',async t=>{
  const store=await testStore(t),unknown=fixtureTransport('unknown'),service=new NotificationService(store,unknown.transport,'https://bots.example');
  const user=session(),id=randomUUID();await service.register(id,registration,user);await store.chat('scout','assistant','Reply');await service.tick();await service.tick();assert.equal(unknown.delivered.length,1);
  assert.equal((await store.query<{status:string}>('SELECT status FROM notification_outbox'))[0].status,'unknown');
  const invalid=fixtureTransport('invalid'),next=new NotificationService(store,invalid.transport,'https://bots.example');await store.chat('scout','assistant','Next');await next.tick();assert.equal(await next.get(id,user),null);
});

test('logout, expiry, registration generation and cold restart fence queued deliveries',async t=>{
  const store=await testStore(t),{transport,delivered}=fixtureTransport(),service=new NotificationService(store,transport,'https://bots.example');
  const user=session(),id=randomUUID();await service.register(id,registration,user);await store.chat('scout','assistant','Before logout');await service.endSession(user.id);await service.tick();assert.equal(delivered.length,0);
  const next=session();await service.register(id,registration,next);await store.chat('scout','assistant','Before token rotation');await service.register(id,{...registration,token:'c'.repeat(64)},next);await service.tick();assert.equal(delivered.length,0);
  await store.chat('scout','assistant','Before expiry');await store.query('UPDATE notification_installations SET expires_at=0');await service.tick();assert.equal(delivered.length,0);
  await service.register(id,registration,next);await store.chat('scout','assistant','Before restart');await service.initialize();await service.tick();assert.equal(delivered.length,0);
});

test('tenant RLS prevents installation hijack and membership revocation suppresses queued push',async t=>{
  const {A,B,a,b,admin,schema}=await testTenancy(t),{transport,delivered}=fixtureTransport();
  const first=new NotificationService(A,transport,'https://bots.example'),second=new NotificationService(B,transport,'https://bots.example');
  const alice=session(a),bob=session(b),id=randomUUID();await first.register(id,registration,alice);
  assert.equal(await second.get(id,bob),null);
  await second.remove(id,bob);assert.ok(await first.get(id,alice));
  await assert.rejects(first.register(id,registration,bob));
  await second.register(id,{...registration,token:'b'.repeat(64)},bob);
  const bot=(await A.bots())[0];await A.chat(bot.id,'assistant','Private reply');
  await admin.query(`UPDATE ${schema}.tenant_memberships SET active=false WHERE user_id=$1`,[a.userId]);
  await first.tick();assert.equal(delivered.length,0);assert.equal((await A.query('SELECT id FROM notification_installations')).length,0);
  assert.ok(await second.get(id,bob));
});

test('HTTP notifications enforce authentication, origin, session ownership and durable logout cleanup',async t=>{
  const {createApp}=await import('../src/server.ts');
  const {listen}=await import('../src/hosted.ts');
  const store=await testStore(t),{transport}=fixtureTransport(),appUrl='https://bots.example';
  const app=await createApp({port:0,seconds:60,publicUrl:appUrl,appUrl,bridgeSecret:'fixture',agentConfigured:false,password:'test-password-long'}, {dispatch:async()=>{throw new Error('No execution');},terminate:async()=>{},notificationTransport:transport},store);
  t.after(()=>app.close());const base=`http://127.0.0.1:${await listen(app.server,0)}`;
  const call=(path:string,method:string,body?:unknown,headers:Record<string,string>={})=>fetch(base+path,{method,headers:{'Content-Type':'application/json',Origin:appUrl,...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const id=randomUUID(),path=`/api/notifications/installations/${id}`;
  assert.equal((await call('/api/notifications/config','GET')).status,401);
  const login=await call('/login','POST',{password:'test-password-long'}),cookie=login.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await call(path,'PUT',registration,{Cookie:cookie,Origin:'https://wrong.example'})).status,403);
  assert.equal((await call(path,'PUT',registration,{Cookie:cookie})).status,200);
  const read=await call(path,'GET',undefined,{Cookie:cookie});assert.equal(read.status,200);assert.ok(!(await read.text()).includes(registration.token!));
  assert.equal((await call(path+'/presence','PUT',{active:true,botId:'scout'},{Cookie:cookie})).status,200);
  assert.equal((await call(path+'/presence','PUT',{active:'true',botId:'scout'},{Cookie:cookie})).status,400);
  await store.chat('maker','assistant','Queued before logout');
  assert.equal((await call('/api/auth/logout','POST',{}, {Cookie:cookie})).status,200);
  assert.equal((await store.query('SELECT id FROM notification_installations')).length,0);
  assert.equal((await store.query('SELECT id FROM notification_outbox')).length,0);
  assert.equal((await call(path,'GET',undefined,{Cookie:cookie})).status,401);
  const next=await call('/login','POST',{password:'test-password-long'}),other=next.headers.get('set-cookie')!.split(';')[0];
  await call(path,'PUT',registration,{Cookie:other});assert.equal((await call(path,'DELETE',{}, {Cookie:other})).status,200);
  assert.equal((await call(path,'GET',undefined,{Cookie:other})).status,404);
});

test('restored tenant quarantine removes push authority and all queued alerts',async t=>{
  const fixture=await testTenancy(t),{transport}=fixtureTransport();
  const service=new NotificationService(fixture.A,transport,'https://bots.example');
  await service.register(randomUUID(),registration,session(fixture.a));
  const bot=(await fixture.A.bots())[0];await fixture.A.chat(bot.id,'assistant','Queued');
  assert.equal((await fixture.A.query('SELECT id FROM notification_outbox')).length,1);
  await fixture.tenancy.close();
  const {quarantineRestoredTenancy}=await import('../src/tenancy/admin.ts');
  const database=await fixture.admin.query<{name:string}>('SELECT current_database() AS name');
  await quarantineRestoredTenancy(fixture.adminUrl,{schema:fixture.schema,expectedDatabase:database.rows[0].name,operationId:randomUUID()});
  assert.equal((await fixture.admin.query(`SELECT id FROM ${fixture.schema}.notification_installations`)).rowCount,0);
  assert.equal((await fixture.admin.query(`SELECT id FROM ${fixture.schema}.notification_outbox`)).rowCount,0);
});

test('independent browser tab presence leases never clear another active tab',async t=>{
  const store=await testStore(t),{transport,delivered}=fixtureTransport(),service=new NotificationService(store,transport,'https://bots.example');
  const user=session(),id=randomUUID(),activeTab=randomUUID(),inactiveTab=randomUUID();
  await service.register(id,registration,user);
  await service.presence(id,user,true,'scout',activeTab);
  await service.presence(id,user,false,null,inactiveTab);
  await store.chat('scout','assistant','Visible in the active tab');await service.tick();assert.equal(delivered.length,0);
  await service.presence(id,user,true,'maker',inactiveTab);
  await service.presence(id,user,false,null,activeTab);
  await store.chat('maker','assistant','Visible in second tab');await service.tick();assert.equal(delivered.length,0);
  await store.chat('scout','assistant','No longer visible');await service.tick();assert.equal(delivered.length,1);
  await service.presence(id,user,false,null,inactiveTab);
  await store.chat('maker','assistant','All tabs inactive');await service.tick();assert.equal(delivered.length,2);
  await assert.rejects(service.presence(id,user,true,'scout','arbitrary-source'));
  await service.remove(id,user);assert.equal((await store.query('SELECT * FROM notification_presence')).length,0);
});

test('logout or shutdown after the eligibility query still prevents push dispatch', async t => {
  for (const reason of ['logout', 'shutdown']) {
    const store = await testStore(t);
    const { transport, delivered } = fixtureTransport();
    const service = new NotificationService(store, transport, 'https://bots.example');
    const user = session();
    await service.register(randomUUID(), registration, user);
    await store.chat('scout', 'assistant', 'A reply');

    // Finish the claim and eligibility transactions, then revoke before tick resumes.
    const transaction = store.transaction.bind(store);
    let commits = 0;
    store.transaction = async <T>(fn: () => Promise<T>) => {
      const result = await transaction(fn);
      if (++commits === 2) {
        if (reason === 'logout') await service.endSession(user.id);
        else service.close();
      }
      return result;
    };
    await service.tick();
    assert.ok(commits >= 2);
    assert.deepEqual(delivered, [], reason);
  }
});
