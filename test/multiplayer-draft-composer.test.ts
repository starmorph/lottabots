import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { act, createElement, isValidElement } from 'react';
import type { AssistantRuntime } from '@assistant-ui/react';
import type { MultiplayerThread } from '../shared/contracts/multiplayer.ts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { transformWithOxc } from 'vite';

const dependency = (name: string) => JSON.stringify(import.meta.resolve(name));
const local = (name: string) => JSON.stringify(new URL(name, import.meta.url).href);
const original = await readFile(
  new URL('../web/features/multiplayer/MultiplayerConversation.tsx', import.meta.url),
  'utf8',
);
const source = original.replace(/^import\s[\s\S]*?;\n/gm, '');
// Keep React, query mutations, composer runtime, validation, and request identities real.
// The DOM chrome and server transport are replaced to exercise lifecycle behavior without a browser.
const prelude = `
import React, {useEffect,useRef,useState} from ${dependency('react')};
import {useExternalStoreRuntime as useRealRuntime,AssistantRuntimeProvider} from ${dependency('@assistant-ui/react')};
import {useMutation,useQueryClient,useQuery} from ${dependency('@tanstack/react-query')};
import {useRequestIdentity} from ${local('../web/features/multiplayer/use-request-identity.ts')};
import {parseMultiplayerThread,parseMultiplayerArtifact} from ${local('../web/features/multiplayer/validation.ts')};
import {accessLabel,ownerDisclosure,threadIsWorking,threadStatusLabel} from ${local('../web/features/multiplayer/presentation.ts')};
let harness;
export const configure=value=>{harness=value};
const useExternalStoreRuntime=options=>{const runtime=useRealRuntime(options);harness.runtime=runtime;return runtime};
const usePrivateSession=()=>({scope:{assertActive(){},json:(path,body)=>harness.send(path,body)}});
const multiplayerKey=['multiplayer'];
const useMultiplayerThread=id=>useQuery({queryKey:[...multiplayerKey,'thread',id],queryFn:()=>harness.read(),initialData:harness.initial,enabled:false,retry:false});
const useMultiplayerPeople=()=>({data:{people:[]}}),useRefreshMultiplayer=()=>async()=>{},accessLost=()=>false;
const Box=({children,...props})=>React.createElement('div',null,children);
const ThreadPrimitive={Root:Box,Viewport:Box,ScrollToBottom:()=>null};
const ChatComposer=({attachments,status})=>React.createElement('div',{'data-composer':'true'},attachments,status);
const RequestReview=props=>{harness.review=props;return React.createElement('p',null,props.unconfirmed?'Delivery unconfirmed':'')};
import {PALETTE,avatarInk} from ${local('../web/components/avatar-parts.ts')};
const defaultAvatar=()=>({color:0}),modelLabel=()=>'';
const Avatar=()=>null,Icon=()=>null,SharedBotBadge=()=>null,BotModelBadge=()=>null,SelectField=()=>null;
const ArrowLeft=()=>null,Download=()=>null,MoreHorizontal=()=>null,UsersRound=()=>null;
const LoadingLabel=({children})=>children,ReactMarkdown=({children})=>React.createElement('span',null,children),remarkGfm=()=>{},Modal=Box;
`;
const { code } = await transformWithOxc(prelude + source, 'draft-composer.tsx', {
  jsx: { runtime: 'classic' },
});
const loaded = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const configure: unknown = loaded.configure,
  render: unknown = loaded.MultiplayerConversation;

const draft: MultiplayerThread = {
  id: 'draft-test',
  bot: {
    id: 'atlas',
    name: 'Atlas',
    owner: { id: 'alice', label: 'Alice' },
    company: { id: 'co', name: 'Company' },
    visibility: 'company',
    access: 'request',
    description: '',
    policyRevision: 1,
    joined: true,
    ownerCanView: true,
    acceptsBotRequests: true,
  },
  sourceBot: { id: 'builder', name: 'Bot builder' },
  requester: { id: 'me', label: 'Me' },
  title: 'Request to Atlas',
  participants: [],
  status: 'draft',
  createdAt: 1,
  updatedAt: 1,
  expiresAt: Number.MAX_SAFE_INTEGER,
  lastMessage: 'Prepared message',
  ownerCanView: true,
  canApprove: true,
  canCancel: true,
  canSend: false,
  canManageParticipants: false,
  archived: false,
  messages: [
    {
      id: 'prepared',
      kind: 'user',
      content: 'Prepared message',
      createdAt: 1,
      author: { id: 'me', label: 'Me' },
      artifactIds: ['selected'],
    },
  ],
  artifacts: ['selected', 'available'].map((id) => ({
    id,
    name: `${id}.txt`,
    mime: 'text/plain',
    size: 1,
    url: `/api/multiplayer/threads/draft-test/artifacts/${id}`,
  })),
  tasks: [],
};

test('draft composer preserves edits across polling and freezes uncertain sends until an authoritative read', async () => {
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
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  let remote = draft,
    readAllowed = true;
  const harness: {
    initial: MultiplayerThread;
    runtime: AssistantRuntime | null;
    review: { onReview: (action: 'send') => Promise<void> } | null;
    send: (path: string, body: Record<string, unknown>) => Promise<never>;
    read: () => Promise<MultiplayerThread>;
  } = {
    initial: draft,
    runtime: null,
    review: null,
    send: async (path, body) => {
      calls.push({ path, body });
      throw new Error('Network response lost');
    },
    read: async () => {
      if (!readAllowed) throw new Error('Offline');
      return remote;
    },
  };
  try {
    assert.equal(typeof configure, 'function');
    assert.equal(typeof render, 'function');
    if (typeof configure !== 'function' || typeof render !== 'function')
      throw new Error('Missing component');
    configure(harness);
    const renderComponent = render;
    let executionEnabled = true;
    function Component() {
      const element: unknown = renderComponent({
        id: draft.id,
        executionEnabled,
        onBack() {},
        onThreadChange() {},
      });
      assert.ok(isValidElement(element));
      return element;
    }
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Component))),
    );
    assert.ok(harness.runtime);
    const composer = harness.runtime.thread.composer;
    assert.equal(composer.getState().text, 'Prepared message');
    executionEnabled = false;
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Component))),
    );
    assert.equal(harness.runtime.thread.getState().isDisabled, true);
    await act(async () => composer.send());
    assert.equal(calls.length, 0, 'paused execution cannot submit a prepared draft');
    assert.equal(composer.getState().text, 'Prepared message');
    executionEnabled = true;
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Component))),
    );
    assert.equal(harness.runtime.thread.getState().isDisabled, false);
    assert.equal(
      host.querySelectorAll('.chat-message').length,
      0,
      'unsent content is not a sent-looking bubble',
    );
    assert.ok(host.querySelector('[data-composer]'));
    assert.ok(host.querySelector('[aria-label="Remove selected.txt attachment"]'));
    assert.equal(
      host.querySelector('[aria-label="Remove available.txt attachment"]'),
      null,
      'available upload pool is not silently selected',
    );
    await act(async () => composer.setText('Edited message'));
    await act(async () =>
      client.setQueryData(['multiplayer', 'thread', draft.id], { ...draft, updatedAt: 2 }),
    );
    assert.equal(
      composer.getState().text,
      'Edited message',
      'polling must not overwrite local edits',
    );
    const remove = host.querySelector('[aria-label="Remove selected.txt attachment"]');
    assert.ok(remove);
    await act(async () => remove.dispatchEvent(new window.Event('click', { bubbles: true })));
    // A definite fresh read after failure restores the exact edited draft.
    await act(async () => {
      await composer.send();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(composer.getState().text, 'Edited message');
    assert.ok(host.querySelector('[data-composer]'));
    assert.deepEqual(calls[0].body.artifactIds, []);
    assert.equal(calls[0].body.prompt, 'Edited message');
    assert.equal(calls[0].body.action, 'send');
    assert.equal(calls[0].path, '/api/multiplayer/threads/draft-test/review');
    // The next failure is known to have sealed the request; editing must remain unavailable.
    remote = {
      ...draft,
      canCancel: false,
      messages: [{ ...draft.messages[0], content: 'Edited message', artifactIds: [] }],
    };
    await act(async () => {
      await composer.send();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(host.querySelector('[data-composer]'), null);
    assert.match(host.textContent ?? '', /Delivery unconfirmed/);
    assert.equal(host.querySelectorAll('.chat-message').length, 0);
    assert.ok(harness.review);
    await act(async () => harness.review?.onReview('send'));
    assert.deepEqual(
      calls[2].body,
      calls[1].body,
      'Finish sending reuses the sealed payload and request identity',
    );
    // An unreadable server cannot unlock the old editable projection.
    readAllowed = false;
    await act(async () => harness.review?.onReview('send'));
    assert.equal(host.querySelector('[data-composer]'), null);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
