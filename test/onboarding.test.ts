import test from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { testStore, testTenancy } from './helpers/model-database.ts';
import {
  onboardingContext,
  exploreOnboarding,
  reconcileWorkspaceOnboarding,
} from '../src/onboarding/service.ts';
import { NoteService } from '../src/notes/service.ts';
import type { Store } from '../src/store.ts';
import type { Authorization } from '../shared/contracts/entities.ts';
import type { OnboardingSnapshot, OnboardingStepId } from '../shared/contracts/onboarding.ts';
const step = (snapshot: OnboardingSnapshot | undefined, id: OnboardingStepId) => {
  assert.ok(snapshot);
  const result = snapshot.steps.find((item) => item.id === id);
  assert.ok(result);
  return result;
};
async function reply(
  store: Store,
  botId: string,
  status = 'completed',
  authorization?: Authorization,
  artifactIds: string[] = [],
) {
  const task = await store.createTask(botId, 'A private exercise', { authorization, artifactIds });
  await store.saveTask({ ...task, status: 'running' });
  await store.finishTask(
    task.id,
    status,
    status === 'completed' ? 'A successful private reply' : 'Private failure details',
  );
  return task;
}
test('guide enrollment and exploration never count greetings, visits, failed tasks or incomplete replies as completion', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  const initial = await onboardingContext(store, 'onboarding');
  assert.ok(initial);
  assert.equal(initial.totalCount, 5);
  assert.equal(initial.completedCount, 0);
  assert.equal(initial.currentStepId, 'meet-bots');
  assert.equal((await store.tasks()).length, 0);
  assert.equal((await store.desktops()).length, 0);
  const visit = await exploreOnboarding(store, 'onboarding', { stepId: 'meet-bots' });
  assert.equal(step(visit, 'meet-bots').status, 'explored');
  assert.equal(visit.currentStepId, 'personal-chat');
  assert.equal(visit.completedCount, 0);
  assert.deepEqual(await exploreOnboarding(store, 'onboarding', { stepId: 'meet-bots' }), visit);
  await assert.rejects(
    exploreOnboarding(store, 'onboarding', { stepId: 'personal-chat', completed: true }),
  );
  await reply(store, 'scout', 'failed');
  const failure = await onboardingContext(store, 'onboarding');
  assert.equal(step(failure, 'personal-chat').status, 'blocked');
  assert.ok(!JSON.stringify(failure).includes('Private failure'));
  const fake = await store.createTask('scout', 'Never produced a completed reply');
  await store.saveTask({ ...fake, status: 'completed', result: 'A result field is not a reply' });
  await store.chat('scout', 'assistant', 'Still streaming', {
    taskId: fake.id,
    streamState: 'streaming',
  });
  assert.notEqual(
    step(await onboardingContext(store, 'onboarding'), 'personal-chat').status,
    'completed',
  );
  await reply(store, 'scout');
  const completed = await onboardingContext(store, 'onboarding');
  assert.equal(step(completed, 'personal-chat').status, 'completed');
  await reply(store, 'scout', 'interrupted');
  assert.equal(
    step(await onboardingContext(store, 'onboarding'), 'personal-chat').status,
    'completed',
  );
  assert.ok(!JSON.stringify(completed).includes('successful private reply'));
});
test('queued and active attempts are explored without completing or advancing the step', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  await exploreOnboarding(store, 'onboarding', { stepId: 'meet-bots' });
  const task = await store.createTask('scout', 'Try the first chat');
  for (const status of ['queued', 'dispatching', 'running']) {
    await store.saveTask({ ...task, status });
    const snapshot = await onboardingContext(store, 'onboarding');
    const attempted = step(snapshot, 'personal-chat');
    assert.equal(attempted.status, 'explored');
    assert.equal(attempted.reason, 'Your request is still running. Wait for its reply.');
    assert.equal(attempted.exploredAt, task.createdAt);
    assert.equal(snapshot?.completedCount, 0);
    assert.equal(snapshot?.currentStepId, 'personal-chat');
  }
  await store.saveTask({
    ...task,
    status: 'completed',
    result: 'No actual complete assistant reply',
  });
  const unconfirmed = step(await onboardingContext(store, 'onboarding'), 'personal-chat');
  assert.equal(unconfirmed.status, 'explored');
  assert.match(unconfirmed.reason ?? '', /no confirmed complete reply/);
  await store.saveTask({ ...task, status: 'interrupted' });
  assert.equal(
    step(await onboardingContext(store, 'onboarding'), 'personal-chat').status,
    'blocked',
  );
  await store.saveTask({ ...task, status: 'running' });
  await store.finishTask(task.id, 'completed', 'Confirmed final reply');
  const completed = step(await onboardingContext(store, 'onboarding'), 'personal-chat');
  assert.equal(completed.status, 'completed');
  assert.equal(completed.reason, undefined);
});

test('actual core actions require saved notes, attachment replies and a successful new custom bot trial', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  await store.updateBotProfile('scout', {
    name: 'Renamed assistant',
    instructions: 'Custom instructions',
  });
  const upload = await store.saveArtifact({
    botId: 'scout',
    name: 'example.txt',
    mime: 'text/plain',
    content: Buffer.from('Private sample'),
  });
  assert.equal(
    step(await onboardingContext(store, 'onboarding'), 'attach-file').status,
    'not_started',
  );
  await reply(store, 'scout', 'completed', undefined, [upload.id]);
  await new NoteService(store).operate(
    'scout',
    'create',
    { title: 'Preference', content: 'Private note text' },
    { requestId: 'note' },
  );
  const newPersonal = await store.createBot(
    { name: 'Another Personal', templateId: 'personal' },
    'new-personal',
  );
  await reply(store, newPersonal.id);
  assert.notEqual(
    step(await onboardingContext(store, 'onboarding'), 'create-bot').status,
    'completed',
  );
  const custom = await store.createBot(
    { name: 'Release notes', instructions: 'Write concise release notes' },
    'custom',
  );
  let state = await onboardingContext(store, 'onboarding');
  assert.equal(step(state, 'create-bot').status, 'explored');
  assert.equal(step(state, 'create-bot').evidence?.botId, custom.id);
  await reply(store, custom.id);
  await reply(store, 'reviewer');
  state = await onboardingContext(store, 'onboarding');
  assert.ok(state);
  assert.equal(state.completedCount, 5);
  assert.equal(state.companions.find((bot) => bot.botId === 'scout')?.name, 'Renamed assistant');
  assert.ok(!JSON.stringify(state).includes('Private note text'));
  const saved = (await store.bot('onboarding')).onboarding;
  assert.ok(saved);
  assert.equal(Object.keys(saved.completed).length, 5);
  await store.saveBot({ ...(await store.bot(custom.id)), deletedAt: Date.now() });
  const afterDelete = step(await onboardingContext(store, 'onboarding'), 'create-bot');
  assert.equal(afterDelete.status, 'completed');
  assert.equal(afterDelete.evidence?.botId, undefined);
  assert.equal(afterDelete.evidence?.taskId, undefined);
});
test('a saved note from a failed model task remains incomplete until a successful requested save', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  const notes = new NoteService(store);
  const failed = await store.createTask('scout', 'Remember a preference');
  await store.saveTask({ ...failed, status: 'running' });
  await notes.operate(
    'scout',
    'create',
    { title: 'Preference', content: 'Concise' },
    { requestId: 'failed-note', sourceTaskId: failed.id },
  );
  await store.finishTask(failed.id, 'failed', 'Interrupted before a reply');
  assert.equal(step(await onboardingContext(store, 'onboarding'), 'save-note').status, 'blocked');
  const good = await store.createTask('scout', 'Remember another preference');
  await store.saveTask({ ...good, status: 'running' });
  await notes.operate(
    'scout',
    'create',
    { title: 'Style', content: 'Concrete examples' },
    { requestId: 'good-note', sourceTaskId: good.id },
  );
  await store.finishTask(good.id, 'completed', 'Saved the preference');
  assert.equal(step(await onboardingContext(store, 'onboarding'), 'save-note').status, 'completed');
});

test('new guides exclude prior activity and scheduled tasks; marker survives renaming and ordinary names do not enroll', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  const prior = await reply(store, 'scout');
  const guide = await store.createBot(
    { name: 'Renamed tutorial', templateId: 'onboarding' },
    'new-guide',
  );
  await store.saveBot({
    ...guide,
    onboarding: { version: 1, startedAt: Date.now() + 1, explored: {}, completed: {} },
  });
  assert.equal(
    step(await onboardingContext(store, guide.id), 'personal-chat').status,
    'not_started',
  );
  await store.saveBot({
    ...(await store.bot(guide.id)),
    onboarding: { version: 1, startedAt: prior.createdAt + 1, explored: {}, completed: {} },
  });
  const scheduled = await store.createTask('scout', 'Scheduled output');
  await store.saveTask({ ...scheduled, status: 'running', routine: { kind: 'scheduled' } });
  await store.finishTask(scheduled.id, 'completed', 'Routine reply');
  assert.equal(
    step(await onboardingContext(store, guide.id), 'personal-chat').status,
    'not_started',
  );
  const ordinary = await store.createBot({ name: 'Onboarding' }, 'ordinary');
  assert.equal(await onboardingContext(store, ordinary.id), undefined);
  const internal = await store.createBot(
    { name: 'Shared internal', templateId: 'onboarding' },
    'internal',
  );
  await store.saveBot({
    ...internal,
    multiplayerExecution: {
      threadId: 't',
      sourceBotId: 's',
      requesterUserId: 'u',
      requesterWorkspaceId: 'w',
    },
  });
  assert.equal(await onboardingContext(store, internal.id), undefined);
});
test('progress and owner metadata are tenant isolated, including current membership and scope fences', async (t) => {
  const f = await testTenancy(t, { legacyStarters: false });
  const guide = (await f.A.bots()).find((bot) => bot.templateId === 'onboarding')!;
  const personal = (await f.A.bots()).find((bot) => bot.templateId === 'personal')!;
  await reply(f.A, personal.id, 'completed', f.a);
  assert.equal(
    step(await onboardingContext(f.A, guide.id, f.a), 'personal-chat').status,
    'completed',
  );
  await assert.rejects(onboardingContext(f.A, guide.id));
  await assert.rejects(onboardingContext(f.A, guide.id, f.b), /match/);
  await assert.rejects(onboardingContext(f.B, guide.id, f.b), /not found/);
  await assert.rejects(
    onboardingContext(f.A, guide.id, {
      ...f.a,
      authorizationVersion: f.a.authorizationVersion + 1,
    }),
    /denied/,
  );
  const bguide = (await f.B.bots()).find((bot) => bot.templateId === 'onboarding')!;
  assert.equal((await onboardingContext(f.B, bguide.id, f.b))?.completedCount, 0);
});

test('onboarding HTTP is authenticated, records exploration only, and exposes no internal progress through ordinary state', async (t) => {
  const { createApp } = await import('../src/server.ts');
  const store = await testStore(t, { legacyStarters: false });
  const config = {
    port: 0,
    seconds: 600,
    publicUrl: 'https://example.test',
    password: 'onboarding-test-password',
    bridgeSecret: 'b'.repeat(40),
    agentConfigured: false,
    executionEnabled: false,
    agentPrewarmEnabled: false,
  };
  const app = await createApp(
    config,
    {
      dispatch: async () => {
        throw new Error('No execution expected');
      },
      terminate: async () => {},
    },
    store,
  );
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  config.port = address.port;
  const base = `http://127.0.0.1:${address.port}`;
  const login = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'onboarding-test-password' }),
  });
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const path = '/api/bots/onboarding/onboarding';
  assert.equal((await fetch(base + path)).status, 401);
  const response = await fetch(base + path, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  const { parseOnboardingSnapshot } = await import('../shared/contracts/onboarding.ts');
  assert.equal(parseOnboardingSnapshot(await response.json()).completedCount, 0);
  const post = (body: unknown, origin = base) =>
    fetch(base + path + '/explored', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ stepId: 'controls' }, 'https://foreign.example')).status, 403);
  assert.equal((await post({ stepId: 'controls', completed: true })).status, 400);
  const visited = await post({ stepId: 'controls' });
  assert.equal(visited.status, 200);
  assert.equal(step(parseOnboardingSnapshot(await visited.json()), 'controls').status, 'explored');
  assert.equal(
    (await fetch(base + '/api/bots/scout/onboarding', { headers: { Cookie: cookie } })).status,
    404,
  );
  const stateText = await (
    await fetch(base + '/api/state', { headers: { Cookie: cookie } })
  ).text();
  assert.ok(stateText.includes('"templateId":"onboarding"'));
  assert.ok(!stateText.includes('"explored":'));
  assert.ok(!stateText.includes('"completed":'));
  assert.equal((await store.tasks()).length, 0);
  assert.equal((await store.desktops()).length, 0);
});

test('ordinary workspace sync sends one coalesced unread guide message for completion elsewhere', async (t) => {
  const { createApp } = await import('../src/server.ts');
  const store = await testStore(t, { legacyStarters: false });
  const plain = await store.createBot({ name: 'Ordinary assistant' }, 'plain-notification');
  const beforePlain = await store.bot(plain.id);
  const app = await createApp(
    {
      port: 0,
      seconds: 600,
      publicUrl: 'https://example.test',
      bridgeSecret: 'b'.repeat(40),
      agentConfigured: false,
      executionEnabled: false,
      agentPrewarmEnabled: false,
    },
    {
      dispatch: async () => {
        throw new Error('No dispatch');
      },
      terminate: async () => {},
    },
    store,
  );
  t.after(() => app.close());
  const notices = async () =>
    (await store.chats('onboarding')).filter((chat) => chat.id.startsWith('onboarding:'));
  await exploreOnboarding(store, 'onboarding', { stepId: 'meet-bots' });
  await reply(store, 'scout', 'failed');
  await app.lab.state();
  assert.equal((await notices()).length, 0);
  const upload = await store.saveArtifact({
    botId: 'scout',
    name: 'sample.txt',
    content: Buffer.from('Private attachment contents'),
  });
  await reply(store, 'scout', 'completed', undefined, [upload.id]);
  assert.equal((await notices()).length, 0, 'offline work is announced at the next state sync');
  const states = await Promise.all(Array.from({ length: 4 }, () => app.lab.state()));
  const delivered = await notices();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].content, /first chat.*attached file/);
  assert.match(delivered[0].content, /Next:.*Remember that I prefer concise answers/);
  assert.doesNotMatch(delivered[0].content, /Private attachment contents|successful private reply/);
  assert.equal((await store.bot('onboarding')).sidebar?.unread, true);
  assert.ok(
    states.every((state) =>
      state.bots
        .find((bot) => bot.id === 'onboarding')
        ?.chats.some((chat) => chat.id === delivered[0].id),
    ),
  );
  assert.equal((await store.tasks('onboarding')).length, 0);
  assert.equal((await store.desktops()).length, 0);
  assert.deepEqual(await store.bot(plain.id), beforePlain);
  await store.updateBotSidebar('onboarding', { readThroughId: delivered[0].id });
  await reconcileWorkspaceOnboarding(store);
  await onboardingContext(store, 'onboarding');
  assert.equal((await notices()).length, 1);
  assert.equal((await store.bot('onboarding')).sidebar?.unread, false);
});

test('completion and its guide message commit atomically and retry without duplicates', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  await reply(store, 'scout');
  const chat = store.chat;
  store.chat = async (...args: Parameters<Store['chat']>) => {
    if (args[0] === 'onboarding') throw new Error('Simulated storage failure');
    return chat.apply(store, args);
  };
  await assert.rejects(reconcileWorkspaceOnboarding(store), /Simulated storage failure/);
  assert.equal((await store.bot('onboarding')).onboarding?.completed['personal-chat'], undefined);
  store.chat = chat;
  await Promise.all([reconcileWorkspaceOnboarding(store), reconcileWorkspaceOnboarding(store)]);
  assert.ok((await store.bot('onboarding')).onboarding?.completed['personal-chat']);
  assert.equal(
    (await store.chats('onboarding')).filter((message) => message.id.startsWith('onboarding:'))
      .length,
    1,
  );
});

test('guide notifications respect enrollment and tenant scope without backfilling completed steps', async (t) => {
  const f = await testTenancy(t, { legacyStarters: false });
  const guideA = (await f.A.bots()).find((bot) => bot.templateId === 'onboarding')!;
  const guideB = (await f.B.bots()).find((bot) => bot.templateId === 'onboarding')!;
  const personalA = (await f.A.bots()).find((bot) => bot.templateId === 'personal')!;
  await reply(f.A, personalA.id, 'completed', f.a);
  await reconcileWorkspaceOnboarding(f.B, f.b);
  assert.equal(
    (await f.B.chats(guideB.id)).filter((message) => message.id.startsWith('onboarding:')).length,
    0,
  );
  await assert.rejects(reconcileWorkspaceOnboarding(f.A, f.b), /match/);
  await reconcileWorkspaceOnboarding(f.A, f.a);
  const messages = (await f.A.chats(guideA.id)).filter((message) =>
    message.id.startsWith('onboarding:'),
  );
  assert.equal(messages.length, 1);
  await f.A.query('DELETE FROM chats WHERE id=$1', [messages[0].id]);
  await reconcileWorkspaceOnboarding(f.A, f.a);
  assert.equal(
    (await f.A.chats(guideA.id)).filter((message) => message.id.startsWith('onboarding:')).length,
    0,
    'already completed milestones are not backfilled or resurrected',
  );
  const fresh = await f.A.createBot(
    { name: 'Fresh enrollment', templateId: 'onboarding' },
    'fresh-notification-guide',
  );
  await reconcileWorkspaceOnboarding(f.A, f.a);
  assert.equal(
    (await f.A.chats(fresh.id)).filter((message) => message.id.startsWith('onboarding:')).length,
    0,
  );
});

test('Connect your apps is optional: skipping moves on, and a linked Slack or connected app completes it', async (t) => {
  const { SlackRepository } = await import('../src/slack/repository.ts');
  const { onboardingWorkerSnapshot } = await import('../src/onboarding/worker-snapshot.ts');
  const f = await testTenancy(t, { legacyStarters: false });
  const guideA = (await f.A.bots()).find((bot) => bot.templateId === 'onboarding')!;
  const guideB = (await f.B.bots()).find((bot) => bot.templateId === 'onboarding')!;

  const initial = await onboardingContext(f.A, guideA.id, f.a);
  assert.equal(step(initial, 'connections').status, 'not_started');
  assert.equal(step(initial, 'connections').optional, true);
  const skipped = await exploreOnboarding(f.A, guideA.id, { stepId: 'connections' }, f.a);
  assert.equal(step(skipped, 'connections').status, 'explored', 'skipping only explores');
  assert.equal(skipped.completedCount, initial?.completedCount, 'optional: never counted');

  // A not-yet-connected app does not complete it; another workspace's Slack link does not either.
  await f.A.query("INSERT INTO connections(id,json) VALUES ('draft-notion',$1)", [
    { id: 'draft-notion', pluginId: 'notion', status: 'not_connected', createdAt: 10 },
  ]);
  await new SlackRepository(f.tenancy).linkAccount(f.b, 'T123', 'UBBB');
  assert.equal(
    step(await onboardingContext(f.A, guideA.id, f.a), 'connections').status,
    'explored',
  );

  // Linking Slack completes it, even after a skip, with a guide message.
  await new SlackRepository(f.tenancy).linkAccount(f.a, 'T123', 'UAAA');
  const linked = await onboardingContext(f.A, guideA.id, f.a);
  assert.equal(step(linked, 'connections').status, 'completed');
  assert.equal(step(linked, 'connections').evidence?.kind, 'app_connected');
  assert.equal(linked?.completedCount, initial?.completedCount);
  assert.ok(
    (await f.A.chats(guideA.id)).some(
      (message) => message.id.startsWith('onboarding:') && /connected an app/.test(message.content),
    ),
  );
  // Older workers only understand exploration for this step.
  const worker = step(onboardingWorkerSnapshot(linked!), 'connections');
  assert.equal(worker.status, 'explored');
  assert.equal(worker.evidence, undefined);
  assert.equal(worker.completedAt, undefined);

  // Any connected app completes it too.
  await f.B.query("INSERT INTO connections(id,json) VALUES ('github-b',$1)", [
    { id: 'github-b', pluginId: 'github', status: 'connected', createdAt: 20 },
  ]);
  const connected = await onboardingContext(f.B, guideB.id, f.b);
  assert.equal(step(connected, 'connections').status, 'completed');
  assert.equal(step(connected, 'connections').evidence?.at, 20);
});

test('a local store without Connections tables still reconciles the apps step', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  assert.equal(step(await onboardingContext(store, 'onboarding'), 'connections').status, 'not_started');
});
