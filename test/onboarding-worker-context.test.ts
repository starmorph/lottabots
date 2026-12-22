import test from 'node:test';
import assert from 'node:assert/strict';
import { agentState } from '../shared/contracts/agent-values.ts';
import { parseAgentBootstrap } from '../shared/contracts/agent-bootstrap.ts';
import { ONBOARDING_STEPS, type OnboardingSnapshot } from '../shared/contracts/onboarding.ts';
import { buildSystemPrompt } from '../src/agent/prompt.ts';
import { guestRuntime } from './helpers/guest-runtime.ts';
import { testStore, testTenancy } from './helpers/model-database.ts';
import { Lab } from '../src/lab.ts';

function snapshot(): OnboardingSnapshot {
  return {
    version: 1,
    botId: 'onboarding',
    startedAt: 1,
    steps: ONBOARDING_STEPS.map((step) => ({ ...step, status: 'not_started', available: true })),
    currentStepId: 'meet-bots',
    completedCount: 0,
    totalCount: 5,
    companions: [{ templateId: 'personal', botId: 'personal', name: 'Personal' }],
  };
}
const bot = { id: 'onboarding', name: 'Onboarding', instructions: '' };

void test('agent bootstrap retains onboarding facts as a validated deep clone, excluding extra contents', () => {
  const progress = snapshot();
  const index = progress.steps.findIndex((step) => step.id === 'save-note');
  progress.steps[index] = {
    ...progress.steps[index],
    status: 'completed',
    completedAt: 10,
    evidence: { kind: 'saved_note', at: 10, botId: 'personal' },
  };
  progress.completedCount = 1;
  const evidence = { ...progress.steps[index].evidence, content: 'PRIVATE NOTE CONTENT' };
  const wire = {
    ...progress,
    extra: 'PRIVATE HISTORY',
    steps: progress.steps.map((step, i) => (i === index ? { ...step, evidence } : step)),
  };
  const decoded = parseAgentBootstrap({
    agentBootstrap: { version: 1, state: { bot, onboarding: wire } },
  });
  assert.deepEqual(decoded?.state.onboarding, progress);
  assert.doesNotMatch(JSON.stringify(decoded), /PRIVATE/);
  evidence.at = 20;
  wire.companions[0].name = 'Changed after parsing';
  assert.equal(decoded?.state.onboarding?.steps[index].evidence?.at, 10);
  assert.equal(decoded?.state.onboarding?.companions[0].name, 'Personal');
});

void test('agent progress parser rejects malformed or unbounded facts and shared execution metadata', () => {
  const progress = snapshot();
  for (const invalid of [
    { ...progress, version: 2 },
    { ...progress, steps: [] },
    { ...progress, startedAt: -1 },
    { ...progress, completedCount: 99 },
    { ...progress, companions: Array.from({ length: 25 }, () => progress.companions[0]) },
    { ...progress, companions: [{ ...progress.companions[0], name: 'x'.repeat(1000) }] },
    {
      ...progress,
      steps: progress.steps.map((step, i) =>
        i === 0 ? { ...step, reason: 'x'.repeat(10000) } : step,
      ),
    },
  ])
    assert.throws(() => agentState({ bot, onboarding: invalid }));
  assert.throws(() =>
    agentState({
      bot: { ...bot, multiplayerExecution: { threadId: 'guest' } },
      onboarding: progress,
    }),
  );
  assert.throws(() => agentState({ bot: { ...bot, id: 'other-bot' }, onboarding: progress }));
  assert.throws(() => agentState({ onboarding: progress }));
  assert.equal(
    agentState({ bot }).onboarding,
    undefined,
    'older coordinators omit the additive field',
  );
});

void test('sandbox model calls use fresh host progress and never accept guest supplied completion', async (t) => {
  const progress = snapshot();
  let modelCalls = 0;
  const guest = guestRuntime(t, {
    getState: async () => ({ mode: 'agent', epoch: 1, bot, onboarding: progress }),
    event: async () => {},
    tool: async () => ({}),
    action: async () => ({}),
    modelRequest: async (_messages, state) => {
      modelCalls++;
      assert.deepEqual(state.onboarding, progress);
      const prompt = buildSystemPrompt(state);
      assert.match(prompt, /Verified onboarding progress/);
      assert.match(prompt, /Do not mark your own completion/);
      assert.match(prompt, /Progress is not authorization/);
      return {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Open Personal to try the next step.' }],
      };
    },
  });
  await guest.request('model', {
    id: 'forged-progress',
    messages: [],
    state: { onboarding: { ...progress, completedCount: 5 } },
  });
  progress.steps[0] = { ...progress.steps[0], status: 'explored', exploredAt: 12 };
  progress.currentStepId = 'personal-chat';
  assert.equal(await guest.run(), 'Open Personal to try the next step.');
  assert.equal(modelCalls, 2);
  const sharedPrompt = buildSystemPrompt({
    bot: {
      ...bot,
      multiplayerExecution: {
        threadId: 'shared',
        sourceBotId: 'source',
        requesterUserId: 'guest',
        requesterWorkspaceId: 'guest-workspace',
      },
    },
    onboarding: progress,
  });
  assert.doesNotMatch(sharedPrompt, /Verified onboarding progress|"startedAt"/);
  assert.doesNotMatch(
    buildSystemPrompt({ bot: { ...bot, id: 'other-bot' }, onboarding: progress }),
    /Verified onboarding progress|"startedAt"/,
  );
});

const config = {
  port: 0,
  seconds: 600,
  publicUrl: 'https://example.test',
  bridgeSecret: 'b'.repeat(40),
  agentConfigured: true,
};
async function claim(lab: Lab, botId: string, prompt: string) {
  const task = await lab.submit(botId, prompt);
  await lab.pump(botId);
  const attemptId = (await lab.store.task(task.id)).attemptId;
  assert.ok(attemptId);
  const identity = { attemptId, executionId: `worker-${task.id}` };
  await lab.claimRun(task.id, identity);
  return { task, identity };
}

void test('task context exposes metadata only to personal onboarding and omits it from other and shared bots', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  const lab = await Lab.open(store, config, {
    dispatch: async () => 'fixture-run',
    terminate: async () => {},
    authorizeMultiplayerExecution: async () => {},
  });
  t.after(() => lab.close());
  const start = await claim(lab, 'onboarding', 'Begin the product walkthrough');
  assert.ok((await lab.taskContext(start.task.id, start.identity)).onboarding);
  await lab.finishRun(start.task.id, {
    ...start.identity,
    text: 'Open Personal for the first exercise.',
  });
  for (const prompt of ['PRIVATE PERSONAL FIRST TASK', 'PRIVATE PERSONAL FOLLOWUP']) {
    const personal = await claim(lab, 'scout', prompt);
    assert.equal(
      (await lab.taskContext(personal.task.id, personal.identity)).onboarding,
      undefined,
    );
    await lab.finishRun(personal.task.id, {
      ...personal.identity,
      text: 'PRIVATE PERSONAL RESPONSE',
    });
  }
  const guide = await store.bot('onboarding');
  assert.ok(guide.onboarding);
  await store.saveBot({
    ...guide,
    onboarding: {
      ...guide.onboarding,
      completed: {
        ...guide.onboarding.completed,
        'company-chat': {
          kind: 'shared_reply',
          at: Date.now(),
          botId: 'REVOKED_PRIVATE_BOT',
          threadId: 'REVOKED_PRIVATE_THREAD',
        },
      },
    },
  });
  const onboarding = await claim(lab, 'onboarding', 'Continue my product walkthrough');
  const context = await lab.taskContext(onboarding.task.id, onboarding.identity);
  assert.equal(context.onboarding?.botId, 'onboarding');
  assert.equal(context.bot.onboarding, undefined);
  assert.doesNotMatch(JSON.stringify(context), /REVOKED_PRIVATE/);
  assert.equal(
    (await store.bot('onboarding')).onboarding?.completed['company-chat']?.threadId,
    'REVOKED_PRIVATE_THREAD',
  );
  assert.equal(
    context.onboarding?.steps.find((step) => step.id === 'personal-chat')?.status,
    'completed',
  );
  assert.doesNotMatch(JSON.stringify(context), /PRIVATE PERSONAL/);
  assert.ok(context.onboarding?.companions.some((companion) => companion.botId === 'scout'));
  const guest = await store.createBot(
    { name: 'Shared execution', instructions: 'Explicit shared instructions' },
    'guest-onboarding',
  );
  await store.saveBot({
    ...guest,
    templateId: 'onboarding',
    multiplayerExecution: {
      threadId: 'thread',
      sourceBotId: 'scout',
      requesterUserId: 'guest',
      requesterWorkspaceId: 'guest-workspace',
    },
  });
  const shared = await claim(lab, guest.id, 'Use only this shared conversation');
  assert.equal((await lab.taskContext(shared.task.id, shared.identity)).onboarding, undefined);
});

void test('tenant worker progress remains in its authorized workspace and stops after membership revocation', async (t) => {
  const fixture = await testTenancy(t, { legacyStarters: false });
  const ownGuide = (await fixture.A.bots()).find(
    (candidate) => candidate.templateId === 'onboarding',
  );
  const otherBots = await fixture.B.bots();
  const otherPersonal = otherBots.find((candidate) => candidate.templateId === 'personal');
  assert.ok(ownGuide);
  assert.ok(otherPersonal);
  await fixture.B.saveBot({ ...otherPersonal, name: 'OTHER PRIVATE BOT NAME' });
  await fixture.B.chat(otherPersonal.id, 'user', 'OTHER PRIVATE CHAT CONTENT');
  const lab = await Lab.open(
    fixture.A,
    { ...config, tenantScope: fixture.a },
    {
      dispatch: async () => 'fixture-run',
      terminate: async () => {},
    },
  );
  try {
    const work = await claim(lab, ownGuide.id, 'Continue the walkthrough');
    const context = await lab.taskContext(work.task.id, work.identity);
    assert.equal(context.onboarding?.botId, ownGuide.id);
    assert.ok(
      context.onboarding?.companions.every(
        (companion) => !otherBots.some((other) => other.id === companion.botId),
      ),
    );
    assert.doesNotMatch(JSON.stringify(context), /OTHER PRIVATE/);
    await fixture.admin.query(
      `UPDATE "${fixture.schema}".tenant_memberships SET active=false WHERE user_id=$1 AND workspace_id=$2`,
      [fixture.a.userId, fixture.a.workspaceId],
    );
    await assert.rejects(
      lab.taskContext(work.task.id, work.identity),
      /membership|authorization|revoked|inactive|access/i,
    );
  } finally {
    await lab.close();
  }
});
