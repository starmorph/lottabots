import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement, isValidElement, act, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { transformWithOxc } from 'vite';
import { ONBOARDING_STEPS } from '../shared/contracts/onboarding.ts';
import type { OnboardingSnapshot, OnboardingStepId } from '../shared/contracts/onboarding.ts';
import {
  onboardingAction,
  PERSONAL_FIRST_PROMPT,
  SAMPLE_FILE_CONTENT,
  SAMPLE_FILE_PROMPT,
  SAMPLE_POSTS_PROMPT,
  SAMPLE_POSTS_FILE,
} from '../web/features/onboarding/actions.ts';
import { readGuideSession, saveGuideSession } from '../web/features/onboarding/guide-session.ts';
import type { OnboardingAction } from '../web/features/onboarding/actions.ts';
const snapshot: OnboardingSnapshot = {
  version: 1,
  botId: 'guide',
  startedAt: 1,
  completedCount: 0,
  totalCount: 5,
  currentStepId: 'meet-bots',
  steps: ONBOARDING_STEPS.map((step) => ({ ...step, status: 'not_started', available: true })),
  companions: [
    { templateId: 'personal', botId: 'private-personal', name: 'My helper' },
    { templateId: 'bot-builder', botId: 'private-builder', name: 'Workshop' },
    { templateId: 'public-comms', botId: 'private-comms', name: 'Editor' },
  ],
};
function step(id: OnboardingStepId) {
  const value = snapshot.steps.find((item) => item.id === id);
  assert.ok(value);
  return value;
}
test('guide actions use authorized template identities, preserve exact first prompt, and never infer from bot names', () => {
  assert.deepEqual(onboardingAction(snapshot, step('meet-bots')), {
    stepId: 'meet-bots',
    onboardingBotId: 'guide',
    kind: 'bot',
    botId: 'private-personal',
    prompt: PERSONAL_FIRST_PROMPT,
  });
  assert.equal(PERSONAL_FIRST_PROMPT, "Explain LottaBots in three short bullets.");
  assert.equal(
    onboardingAction(
      { ...snapshot, companions: [{ templateId: 'unrelated', botId: 'wrong', name: 'Personal' }] },
      step('personal-chat'),
    ),
    null,
  );
  assert.equal(onboardingAction(snapshot, { ...step('company-chat'), available: false }), null);
});
test('sample upload is an explicit action and a newly created bot becomes the trial target', () => {
  assert.equal(onboardingAction(snapshot, step('attach-file'))?.kind, 'sample-file');
  assert.match(SAMPLE_FILE_CONTENT, /added search/);
  const review = onboardingAction(snapshot, step('public-comms'));
  assert.equal(review?.kind, 'sample-file');
  assert.ok(review?.kind === 'sample-file');
  assert.equal(review.botId, 'private-comms');
  assert.deepEqual(review.file, SAMPLE_POSTS_FILE);
  assert.equal(review.prompt, SAMPLE_POSTS_PROMPT);
  assert.match(review.file.content, /## Draft 1/);
  assert.match(review.file.content, /## Draft 2/);
  assert.match(review.prompt ?? '', /attached sample-posts.md/);
  assert.equal(onboardingAction(snapshot, step('create-bot'))?.botId, 'private-builder');
  const trial = onboardingAction(snapshot, {
    ...step('create-bot'),
    status: 'explored',
    evidence: { kind: 'bot_created', at: 2, botId: 'new-release-notes' },
  });
  assert.equal(trial?.botId, 'new-release-notes');
  assert.match(trial?.prompt ?? '', /Write release notes/);
  assert.equal('taskId' in (trial ?? {}), false);
});

const source = (
  await readFile(new URL('../web/features/onboarding/OnboardingPanel.tsx', import.meta.url), 'utf8')
)
  .replace(/^import\s[\s\S]*?;\n/gm, '')
  .replace(/^import ['"].*;\n/gm, '');
const prelude = `
import React,{useState} from ${JSON.stringify(import.meta.resolve('react'))};
import {useMutation,useQuery,useQueryClient} from ${JSON.stringify(import.meta.resolve('@tanstack/react-query'))};
import {parseOnboardingSnapshot} from ${JSON.stringify(new URL('../shared/contracts/onboarding.ts', import.meta.url).href)};
import {ONBOARDING_LABELS,onboardingAction} from ${JSON.stringify(new URL('../web/features/onboarding/actions.ts', import.meta.url).href)};
let harness;export const configure=value=>{harness=value};
const usePrivateSession=()=>({scope:{assertActive(){},json:(path,body)=>harness.json(path,body)}});
const Check=()=>null,ChevronRight=()=>null,Circle=()=>null,Minus=()=>null,X=()=>null,LoadingLabel=({children})=>children;
`;
const { code } = await transformWithOxc(prelude + source, 'onboarding-panel.tsx', {
  jsx: { runtime: 'classic' },
});
const loaded = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const configure: unknown = loaded.configure,
  render: unknown = loaded.OnboardingPanel;
test('panel records only a successful visit and keeps server completion facts unchanged', async () => {
  const { window, document } = parseHTML('<html><body><main id="root"></main></body></html>');
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root');
  assert.ok(host);
  const root = createRoot(host),
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  client.setQueryData(['onboarding', 'guide'], snapshot);
  const writes: Array<{ path: string; body: unknown }> = [],
    actions: OnboardingAction[] = [];
  let visited = false,
    currentBotId = 'guide',
    currentDraft = '';
  let busyBotIds: string[] = [],
    currentAttachmentNames: string[] = [],
    dismissed = false;
  try {
    if (typeof configure !== 'function' || typeof render !== 'function')
      throw new Error('Missing panel');
    configure({
      json: async (path: string, body?: unknown) => {
        if (body) {
          writes.push({ path, body });
          return {
            ...snapshot,
            currentStepId: 'personal-chat',
            steps: snapshot.steps.map((item) =>
              item.id === 'meet-bots' ? { ...item, status: 'explored', exploredAt: 2 } : item,
            ),
          };
        }
        return snapshot;
      },
    });
    const renderPanel = render;
    function Harness() {
      const [minimized, setMinimized] = useState(false);
      const element: unknown = renderPanel({
        botId: 'guide',
        currentBotId,
        currentDraft,
        busyBotIds,
        currentAttachmentNames,
        minimized,
        onMinimize: () => setMinimized((value) => !value),
        onDismiss: () => {
          dismissed = true;
        },
        onAction: async (action: OnboardingAction) => {
          actions.push(action);
          return visited;
        },
      });
      assert.ok(isValidElement(element));
      return element;
    }
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
    );
    assert.match(host.textContent ?? '', /0 of 5 basics completed/);
    assert.doesNotMatch(host.textContent ?? '', /Mark complete|Mark done/);
    const open: Element | undefined = [...host.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Open My helper'),
    );
    assert.ok(open);
    await act(async () => open.dispatchEvent(new window.Event('click', { bubbles: true })));
    assert.equal(writes.length, 0, 'failed or abandoned navigation is not explored');
    visited = true;
    await act(async () => open.dispatchEvent(new window.Event('click', { bubbles: true })));
    assert.deepEqual(writes, [
      { path: '/api/bots/guide/onboarding/explored', body: { stepId: 'meet-bots' } },
    ]);
    assert.equal(actions[0].prompt, PERSONAL_FIRST_PROMPT);
    assert.match(
      host.textContent ?? '',
      /0 of 5 basics completed/,
      'exploring never invents successful completion',
    );
    assert.equal(host.querySelector('.onboarding-steps'), null, 'checklist is collapsed initially');
    const viewSteps = host.querySelector('.onboarding-view-steps');
    assert.ok(viewSteps);
    await act(async () => viewSteps.dispatchEvent(new window.Event('click', { bubbles: true })));
    assert.match(host.textContent ?? '', /Explored/);
    assert.equal(viewSteps.getAttribute('aria-expanded'), 'true');
    await act(async () => viewSteps.dispatchEvent(new window.Event('click', { bubbles: true })));
    assert.equal(
      host.querySelector('.onboarding-steps'),
      null,
      'the header control collapses the checklist',
    );
    assert.equal(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow'), '0');
    currentBotId = 'private-personal';
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
    );
    assert.match(
      host.textContent ?? '',
      /Prepare message/,
      'guidance stays useful inside the destination bot',
    );
    for (const draft of [
      PERSONAL_FIRST_PROMPT,
      `  ${PERSONAL_FIRST_PROMPT} And keep it simple.  `,
    ]) {
      currentDraft = draft;
      await act(async () =>
        root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
      );
      assert.doesNotMatch(
        host.textContent ?? '',
        /Prepare message/,
        'already prepared message hides the redundant action',
      );
    }
    currentBotId = 'guide';
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
    );
    assert.match(
      host.textContent ?? '',
      /Open My helper/,
      'navigation stays available for a different bot',
    );
    currentBotId = 'private-personal';
    for (const draft of ['', 'My own different question']) {
      currentDraft = draft;
      await act(async () =>
        root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
      );
      assert.match(
        host.textContent ?? '',
        /Prepare message/,
        'clearing or replacing the suggestion restores the action',
      );
    }
    const beforeBusy = client.getQueryData<OnboardingSnapshot>(['onboarding', 'guide']);
    assert.ok(beforeBusy);
    await act(async () => {
      client.setQueryData(['onboarding', 'guide'], {
        ...beforeBusy,
        steps: beforeBusy.steps.map((item) =>
          item.id === 'personal-chat'
            ? {
                ...item,
                status: 'blocked',
                reason: 'The latest attempt did not finish successfully.',
              }
            : item,
        ),
      });
    });
    busyBotIds = ['private-personal'];
    currentDraft = '';
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
    );
    assert.match(host.textContent ?? '', /My helper is working. Wait for its reply./);
    assert.doesNotMatch(host.textContent ?? '', /latest attempt did not finish|Prepare message/);
    const busyAction = host.querySelector('.onboarding-action');
    assert.ok(busyAction);
    assert.ok(busyAction.hasAttribute('disabled'));
    const beforeBusyClick = actions.length;
    await act(async () => busyAction.dispatchEvent(new window.Event('click', { bubbles: true })));
    assert.equal(
      actions.length,
      beforeBusyClick,
      'busy bot cannot prepare or upload another request',
    );
    busyBotIds = [];
    await act(async () => {
      client.setQueryData(['onboarding', 'guide'], beforeBusy);
      root.render(createElement(QueryClientProvider, { client }, createElement(Harness)));
    });
    assert.match(host.textContent ?? '', /Prepare message/);
    assert.equal(host.querySelector('.onboarding-action')?.hasAttribute('disabled'), false);
    const minimize = host.querySelector('[aria-label="Minimize Getting started"]');
    assert.ok(minimize);
    await act(async () => minimize.dispatchEvent(new window.Event('click', { bubbles: true })));
    assert.equal(host.querySelector('.onboarding-current'), null);
    const completed: OnboardingSnapshot = {
      ...snapshot,
      completedCount: 1,
      currentStepId: 'attach-file',
      steps: snapshot.steps.map((item) =>
        item.id === 'personal-chat'
          ? {
              ...item,
              status: 'completed',
              completedAt: 3,
              evidence: { kind: 'successful_reply', at: 3, botId: 'private-personal' },
            }
          : item.id === 'meet-bots'
            ? { ...item, status: 'explored', exploredAt: 2 }
            : item,
      ),
    };
    const actionCount = actions.length;
    await act(async () => {
      client.setQueryData(['onboarding', 'guide'], completed);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.match(
      host.textContent ?? '',
      /1 of 5 basics completed/,
      'minimized guide still observes server progress',
    );
    assert.equal(actions.length, actionCount, 'completion does not navigate, upload, or send');
    const expand = host.querySelector('[aria-label="Expand Getting started"]');
    assert.ok(expand);
    await act(async () => expand.dispatchEvent(new window.Event('click', { bubbles: true })));
    assert.match(host.textContent ?? '', /Work with a file/);
    assert.match(host.textContent ?? '', /Attach sample file/);
    currentDraft = SAMPLE_FILE_PROMPT;
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
    );
    assert.match(
      host.textContent ?? '',
      /Attach sample file/,
      'a prompt without its file still needs an attachment',
    );
    currentAttachmentNames = ['sample-release-guide.md'];
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
    );
    assert.equal(
      host.querySelector('.onboarding-action'),
      null,
      'prepared file and prompt hide the redundant action',
    );
    currentAttachmentNames = [];
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
    );
    assert.match(
      host.textContent ?? '',
      /Attach sample file/,
      'removing the file restores its action',
    );
    assert.equal(host.querySelectorAll('[aria-label="Getting started"]').length, 1);
    const dismiss = host.querySelector('[aria-label="Dismiss Getting started"]');
    assert.ok(dismiss);
    await act(async () => dismiss.dispatchEvent(new window.Event('click', { bubbles: true })));
    assert.equal(dismissed, true);
    assert.equal(
      writes.length,
      1,
      'minimizing, expanding and dismissing never modify server progress',
    );
  } finally {
    await act(async () => root.unmount());
    client.clear();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('guide session restoration is scope-specific, optional, and stores no completion or draft contents', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const guide = { botId: 'guide', minimized: true, dismissed: false };
  saveGuideSession(storage, 'alice-workspace', guide);
  assert.deepEqual(readGuideSession(storage, 'alice-workspace'), guide);
  assert.equal(readGuideSession(storage, 'bob-workspace'), null);
  assert.deepEqual(Object.keys(JSON.parse([...values.values()][0])).sort(), [
    'botId',
    'dismissed',
    'minimized',
  ]);
  saveGuideSession(storage, 'alice-workspace', null);
  assert.equal(readGuideSession(storage, 'alice-workspace'), null);
  assert.equal(readGuideSession({ getItem: () => '{invalid' }, 'alice-workspace'), null);
  assert.equal(
    readGuideSession(
      { getItem: () => JSON.stringify({ botId: 'guide', minimized: 'yes', dismissed: false }) },
      'alice-workspace',
    ),
    null,
  );
  assert.equal(
    readGuideSession(
      {
        getItem: () => {
          throw new Error('Storage disabled');
        },
      },
      'alice-workspace',
    ),
    null,
  );
});
