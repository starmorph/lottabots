import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { act, isValidElement } from 'react';
import { parseHTML } from 'linkedom';
import { transformWithOxc } from 'vite';
import type { Bot, Chat } from '../shared/contracts/workspace.ts';

test('the unread divider stays stable during a visit and resets when the chat is reopened', async () => {
  // Exercise the actual hook across workspace refreshes. A null viewport keeps
  // this lifecycle test independent of browser geometry and network delivery.
  const require = createRequire(import.meta.url);
  const reactUrl = pathToFileURL(require.resolve('react')).href;
  const source = (
    await readFile(new URL('../web/lib/use-chat-read-position.ts', import.meta.url), 'utf8')
  )
    .replace(
      "'./chat-viewport'",
      JSON.stringify(new URL('../web/lib/chat-viewport.ts', import.meta.url).href),
    )
    .replace("'react'", JSON.stringify(reactUrl))
    .replace(
      "import { useQueryClient } from '@tanstack/react-query'",
      'const client = {}; const useQueryClient = () => client;',
    )
    .replace(
      "import { usePrivateSession } from '../components/private-session'",
      'const session = {scope:{}}; const usePrivateSession = () => session;',
    )
    .replace(
      "'./conversation-messages'",
      JSON.stringify(new URL('../web/lib/conversation-messages.ts', import.meta.url).href),
    );
  const { code } = await transformWithOxc(
    `${source}
    import React from ${JSON.stringify(reactUrl)};
    function Probe({bot}) {
      const viewport = useRef(null);
      const {divider} = useChatReadPosition(bot, bot.chats, viewport, false);
      return React.createElement('output', null, divider || 'read');
    }
    export function renderProbe(bot, visit) { return React.createElement(Probe, {bot, key:visit}); }
  `,
    'chat-read-position-test.ts',
  );
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
  );
  const renderProbe: unknown = module.renderProbe;
  if (typeof renderProbe !== 'function') throw new Error('Missing read-position probe');
  const render = renderProbe;
  const { window, document } = parseHTML('<html><body><main id="root"></main></body></html>');
  const globals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root');
  assert.ok(host);
  const root = createRoot(host);
  const chats: Chat[] = ['first', 'second', 'later'].map((id, time) => ({
    id,
    time,
    kind: 'assistant',
    content: id,
  }));
  const bot: Bot = {
    id: 'bot',
    name: 'Scout',
    instructions: '',
    color: 'purple',
    paused: false,
    toolPolicyRevision: 1,
    enabledTools: [],
    desktop: null,
    chats,
    tasks: [],
    events: [],
  };
  async function refresh(sidebar: Bot['sidebar'], expected: string, visit = 'initial') {
    const element: unknown = render({ ...bot, sidebar }, visit);
    assert.ok(isValidElement(element));
    await act(async () => root.render(element));
    assert.equal(host?.textContent, expected);
  }
  try {
    await refresh({ unread: true, unreadFromId: 'first' }, 'first');
    await refresh({ unread: true, unreadFromId: 'second' }, 'first');
    await refresh({ unread: false, unreadFromId: null }, 'first');
    await refresh({ unread: true, unreadFromId: 'later' }, 'first');
    await refresh({ unread: false, unreadFromId: null }, 'first');
    // Returning to a read chat removes the old boundary. Live replies while
    // watching that chat must not flash a new divider before acknowledgement.
    await refresh({ unread: false, unreadFromId: null }, 'read', 'reopened');
    await refresh({ unread: true, unreadFromId: 'later' }, 'read', 'reopened');
    await refresh({ unread: false, unreadFromId: null }, 'read', 'reopened');
    // Messages arriving while away establish a new boundary on the next visit.
    await refresh({ unread: true, unreadFromId: 'later' }, 'later', 'returned');
    await refresh({ unread: false, unreadFromId: null }, 'later', 'returned');
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
