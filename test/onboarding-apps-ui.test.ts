import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { act, createElement, isValidElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { transformWithOxc } from 'vite';

// Render the guide's app rows with stubbed session, Slack hooks and icons.
const source = (
  await readFile(new URL('../web/features/onboarding/OnboardingApps.tsx', import.meta.url), 'utf8')
).replace(/^import .*\n/gm, '');
const prelude = `
import React from ${JSON.stringify(import.meta.resolve('react'))};
import {useQuery,useMutation} from ${JSON.stringify(import.meta.resolve('@tanstack/react-query'))};
let harness;export const configure=value=>{harness=value};
const usePrivateSession=()=>({scope:{json:path=>harness.json(path)}});
const LoadingLabel=({children})=>children;
const SIGN_IN_FAILURES={denied:'Slack sign-in was cancelled.',failed:'Slack sign-in did not finish.'};
const useSlackSettings=()=>useQuery({queryKey:['slack-settings'],queryFn:()=>harness.slack()});
const useSlackConnect=returnTo=>useMutation({mutationFn:async()=>harness.connect(returnTo)});
const AppIcon=()=>null,Check=()=>null,ChevronRight=()=>null;
`;
const { code } = await transformWithOxc(prelude + source, 'onboarding-apps-test.tsx', {
  jsx: { runtime: 'classic' },
});
const loaded: Record<string, unknown> = await import(
  `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
);

const plugin = (id: string, availability: string) => ({
  id,
  name: id,
  description: '',
  installed: false,
  availability,
  connections: [{ id: `${id}-oauth`, name: id, availability, authProfiles: ['oauth'] }],
});

test('guide app rows list only configured apps and connect each the right way', async () => {
  const { configure, OnboardingApps, guidedAppRows } = loaded;
  if (
    typeof configure !== 'function' ||
    typeof OnboardingApps !== 'function' ||
    typeof guidedAppRows !== 'function'
  )
    throw Error('Missing guide app rows');
  const render = OnboardingApps;
  const { window, document } = parseHTML('<html><body><main id="root"></main></body></html>');
  const globals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({ window, document, IS_REACT_ACT_ENVIRONMENT: true })) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
  }
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root');
  assert.ok(host);
  let root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let slack: Record<string, unknown> = { configured: true, signIn: true, linked: null };
  let snapshot = {
    plugins: [plugin('github', 'available'), plugin('notion', 'available'), plugin('linear', 'available')],
    connections: [
      { id: 'notion-1', pluginId: 'notion', definitionId: 'notion-oauth', status: 'reconnect_required' },
    ],
  };
  const connects: unknown[] = [],
    setups: unknown[] = [];
  let failure: string | null = null;
  configure({
    slack: async () => structuredClone(slack),
    json: async (path: string) => {
      assert.equal(path, '/api/connections');
      return structuredClone(snapshot);
    },
    connect: async (returnTo: string) => {
      connects.push(returnTo);
    },
  });
  function Harness() {
    const element: unknown = render({
      disabled: false,
      slackFailure: failure,
      onSetup: (target: unknown) => setups.push(target),
    });
    assert.ok(isValidElement(element));
    return element;
  }
  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  const paint = async () => {
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Harness))),
    );
    await flush();
  };
  const refresh = async () => {
    await act(async () => client.invalidateQueries());
    await flush();
  };
  const click = async (label: RegExp) => {
    const found = [...host.querySelectorAll('button')].find((button) =>
      label.test(button.getAttribute('aria-label') ?? button.textContent ?? ''),
    );
    assert.ok(found, `missing ${label}`);
    await act(async () => {
      found.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await flush();
  };
  const rows = () =>
    [...host.querySelectorAll('li strong')].map((item) => item.textContent ?? '');
  try {
    await paint();
    assert.deepEqual(rows(), ['Slack', 'GitHub', 'Notion'], 'only the guided apps, in order');

    await click(/^Connect with Slack$/);
    assert.deepEqual(connects, ['onboarding'], 'Slack signs in from the guide and returns to it');

    await click(/^Connect GitHub$/);
    await click(/^Connect Notion$/);
    assert.deepEqual(setups, [
      { pluginId: 'github', definitionId: 'github-oauth' },
      { pluginId: 'notion', definitionId: 'notion-oauth', connectionId: 'notion-1' },
    ]);

    slack = { ...slack, linked: { userId: 'U1', linkedAt: 1 } };
    snapshot = {
      ...snapshot,
      connections: [{ ...snapshot.connections[0], status: 'connected' }],
    };
    await refresh();
    assert.equal(host.querySelectorAll('.onboarding-app-connected').length, 2);
    assert.match(host.textContent ?? '', /Connected to Slack/);
    assert.match(host.textContent ?? '', /Connected to Notion/);

    // Without Sign in with Slack, Slack points to Connections; unready apps disappear.
    slack = { configured: true, linked: null };
    snapshot = { ...snapshot, plugins: [plugin('github', 'setup_required'), plugin('notion', 'available')] };
    await refresh();
    assert.deepEqual(rows(), ['Slack', 'Notion']);
    assert.match(host.textContent ?? '', /Link it from All connections/);

    // A refused Slack sign-in that came back to the guide shows its fixed message.
    await act(async () => root.unmount());
    root = createRoot(host);
    failure = 'denied';
    await paint();
    assert.match(host.querySelector('[role="alert"]')?.textContent ?? '', /cancelled/);

    slack = { configured: false, linked: null };
    snapshot = { plugins: [], connections: [] };
    await refresh();
    assert.match(host.textContent ?? '', /No apps are set up/);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
