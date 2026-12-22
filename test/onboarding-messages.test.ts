import test from 'node:test';
import assert from 'node:assert/strict';
import { completionMessage } from '../src/onboarding/messages.ts';
import { onboardingWorkerSnapshot } from '../src/onboarding/worker-snapshot.ts';
import {
  ONBOARDING_STEPS,
  type OnboardingSnapshot,
  type OnboardingStepId,
} from '../shared/contracts/onboarding.ts';

function snapshot(currentStepId: OnboardingStepId | null): OnboardingSnapshot {
  return {
    version: 1,
    botId: 'guide',
    startedAt: 100,
    completedCount: 3,
    totalCount: 5,
    currentStepId,
    companions: [{ templateId: 'personal', botId: 'personal', name: 'My assistant' }],
    steps: ONBOARDING_STEPS.map((step) => ({
      ...step,
      available: true,
      status:
        step.id === 'meet-bots'
          ? 'explored'
          : ['personal-chat', 'attach-file', 'save-note'].includes(step.id)
            ? 'completed'
            : 'not_started',
    })),
  };
}

test('directory completion remains compatible with workers that only understand exploration', () => {
  const state = snapshot('participants');
  const company = state.steps.find((step) => step.id === 'company-chat');
  assert.ok(company);
  company.status = 'completed';
  company.completedAt = 150;
  company.evidence = { kind: 'directory_visit', at: 150 };
  const worker = onboardingWorkerSnapshot(state);
  const projected = worker.steps.find((step) => step.id === 'company-chat');
  assert.equal(projected?.status, 'explored');
  assert.equal(projected?.exploredAt, 150);
  assert.equal(projected?.evidence, undefined);
  assert.equal(projected?.completedAt, undefined);
  assert.equal(worker.currentStepId, 'participants');
  assert.equal(company.status, 'completed', 'worker compatibility never changes UI completion');
  assert.match(completionMessage(state, ['company-chat']), /explored company bots/);
});

test('completion message follows the panel to controls when missing starter bots make further core exercises unavailable', () => {
  const state = snapshot('controls');
  for (const step of state.steps)
    if (['create-bot', 'public-comms'].includes(step.id)) step.available = false;
  const message = completionMessage(state, ['save-note']);
  assert.match(message, /You’ve saved a preference/);
  assert.match(message, /Next: Open bot settings/);
  assert.doesNotMatch(message, /Next: Open Explore company bots|Bot builder|undefined/);
});

test('after core completion the message follows the current exploration step rather than jumping to company work', () => {
  const state = snapshot('controls');
  state.completedCount = 5;
  for (const step of state.steps)
    if (step.goal === 'complete' && !step.optional) step.status = 'completed';
  assert.match(completionMessage(state, ['public-comms']), /Next: Open bot settings/);
  state.currentStepId = 'connections';
  assert.match(completionMessage(state, ['bot-collaboration']), /Next: Connect Slack, GitHub or Notion from Getting started/);
  state.currentStepId = 'meet-bots';
  assert.match(
    completionMessage(state, ['personal-chat']),
    /Next: Open Getting started to meet your starter bots/,
  );
  state.currentStepId = null;
  assert.doesNotMatch(completionMessage(state, ['public-comms']), /Next:/);
});

test('current creation step with an existing bot directs its trial and preserves concrete companion names', () => {
  const state = snapshot('create-bot');
  const create = state.steps.find((step) => step.id === 'create-bot');
  assert.ok(create);
  create.status = 'explored';
  create.evidence = { kind: 'bot_created', at: 101, botId: 'new-bot' };
  const message = completionMessage(state, ['save-note']);
  assert.match(message, /Next: Open the new bot from Getting started/);
  assert.doesNotMatch(message, /ask it to create/);
  state.currentStepId = 'attach-file';
  assert.match(completionMessage(state, ['personal-chat']), /Next: Open My assistant, attach/);
});
