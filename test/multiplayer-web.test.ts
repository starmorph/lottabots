import test from 'node:test';
import assert from 'node:assert/strict';
import type { MultiplayerBot, MultiplayerThread } from '../shared/contracts/multiplayer.ts';
import { multiplayerBadge } from '../shared/contracts/multiplayer.ts';
import {
  parseMultiplayerBot,
  parseMultiplayerState,
  parseMultiplayerThread,
  parseMultiplayerArtifact,
  threadArtifactPath,
} from '../web/features/multiplayer/validation.ts';
import {
  accessLabel,
  ownerDisclosure,
  threadStatusLabel,
  threadIsWorking,
  multiplayerInboxCount,
  sharedBotActivity,
  visibleSharedBots,
  botConversations,
} from '../web/features/multiplayer/presentation.ts';

const bot: MultiplayerBot = {
  id: 'alice-bot',
  name: 'Atlas',
  owner: { id: 'alice', label: 'Alice' },
  company: { id: 'company', name: 'Company' },
  visibility: 'company',
  access: 'request',
  description: 'Builds reports',
  policyRevision: 1,
  joined: false,
  ownerCanView: true,
  acceptsBotRequests: true,
};
const thread: MultiplayerThread = {
  id: 'thread',
  bot,
  title: 'Review the report',
  requester: { id: 'bob', label: 'Bob' },
  participants: [{ id: 'bob', label: 'Bob' }],
  status: 'pending',
  createdAt: 1,
  updatedAt: 2,
  expiresAt: 100,
  lastMessage: 'Review the selected report',
  ownerCanView: true,
  canApprove: false,
  canSend: false,
  canCancel: true,
  canManageParticipants: false,
  archived: false,
  messages: [
    {
      id: 'message',
      kind: 'user',
      content: 'Review the selected report',
      createdAt: 1,
      author: { id: 'bob', label: 'Bob' },
      artifactIds: ['file'],
    },
  ],
  artifacts: [
    {
      id: 'file',
      name: 'report.txt',
      mime: 'text/plain',
      size: 12,
      url: threadArtifactPath('thread', 'file'),
    },
  ],
  tasks: [],
};

test('private bots have no sharing badge even when they can collaborate outward', () => {
  assert.equal(multiplayerBadge({ ...bot, visibility: 'private' }), false);
  assert.equal(multiplayerBadge({ ...bot, visibility: 'invited' }), true);
  assert.equal(multiplayerBadge(bot), true);
  assert.equal(multiplayerBadge(undefined), false);
});
test('foreign bot role is the explicit server projection, never guessed from user IDs', () => {
  assert.equal(accessLabel(parseMultiplayerBot(bot)), 'Requests only');
  assert.equal(accessLabel(parseMultiplayerBot({ ...bot, access: 'chat' })), 'Can chat');
  assert.equal(accessLabel(parseMultiplayerBot({ ...bot, access: 'owner' })), 'Owner');
  assert.match(ownerDisclosure(bot), /Alice.*can view this conversation/);
});
test('rejects responses that omit or contradict mandatory owner visibility', () => {
  for (const ownerCanView of [undefined, false, 'true', 1]) {
    assert.throws(() => parseMultiplayerBot({ ...bot, ownerCanView }));
    assert.throws(() => parseMultiplayerThread({ ...thread, ownerCanView }));
  }
});
test('rejects malformed permission fields rather than making controls available', () => {
  for (const canApprove of [undefined, 'false', 0, null])
    assert.throws(() => parseMultiplayerThread({ ...thread, canApprove }));
  assert.throws(() => parseMultiplayerBot({ ...bot, access: 'admin' }));
  assert.throws(() => parseMultiplayerBot({ ...bot, policyRevision: -1 }));
});
test('scoped file URLs cannot silently fall back to private or other-thread artifacts', () => {
  const file = thread.artifacts[0];
  assert.deepEqual(parseMultiplayerArtifact(file, 'thread'), file);
  for (const url of [
    '/api/artifacts/file/file',
    threadArtifactPath('other', 'file'),
    'https://evil.example/file',
    '//evil.example/file',
    `${file.url}?token=secret`,
  ])
    assert.throws(
      () => parseMultiplayerArtifact({ ...file, url }, 'thread'),
      /outside this conversation/,
    );
});
test('valid thread projection keeps only explicit messages, participant visibility and attachments', () => {
  const parsed = parseMultiplayerThread({ ...thread, ownerHistory: ['private'], secret: 'hidden' });
  assert.deepEqual(parsed, thread);
  assert.equal('ownerHistory' in parsed, false);
  assert.equal('secret' in parsed, false);
  assert.equal(threadStatusLabel(parsed), 'Waiting for owner approval');
  assert.equal(threadIsWorking(parsed), false);
  assert.equal(threadIsWorking({ tasks: [{ status: 'running' }] }), true);
});
test('empty personal workspace can still project invitations and joined company bots', () => {
  const state = parseMultiplayerState({
    enabled: true,
    company: bot.company,
    currentUser: thread.requester,
    ownedBots: [],
    joinedBots: [{ ...bot, joined: true }],
    invitations: [],
    threads: [thread],
  });
  assert.equal(state.ownedBots.length, 0);
  assert.equal(state.joinedBots[0].owner.label, 'Alice');
  assert.equal(state.threads.length, 1);
});
test('unsupported deployments have an explicit disabled state', () => {
  const state = parseMultiplayerState({
    enabled: false,
    reason: 'Company access is not assigned.',
    company: null,
    currentUser: null,
    ownedBots: [],
    joinedBots: [],
    invitations: [],
    threads: [],
  });
  assert.equal(state.enabled, false);
  assert.match(state.reason ?? '', /not assigned/);
});

test('submission identities survive rerenders and uncertain responses until content changes or success', async () => {
  const { parseHTML } = await import('linkedom');
  const { act, createElement } = await import('react');
  const { useRequestIdentity } =
    await import('../web/features/multiplayer/use-request-identity.ts');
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
  const root = createRoot(host);
  let identity: ReturnType<typeof useRequestIdentity> | undefined;
  function Harness() {
    identity = useRequestIdentity();
    return null;
  }
  try {
    await act(async () => root.render(createElement(Harness)));
    assert.ok(identity);
    const payload = { prompt: 'Exact request', artifactIds: ['chosen-file'] };
    const first = identity.get('send', payload);
    await act(async () => root.render(createElement(Harness)));
    assert.equal(identity.get('send', payload), first);
    assert.notEqual(identity.get('send', { ...payload, artifactIds: [] }), first);
    const edited = identity.get('send', { ...payload, artifactIds: [] });
    identity.clear('send');
    assert.notEqual(identity.get('send', { ...payload, artifactIds: [] }), edited);
    assert.notEqual(identity.get('review', payload), identity.get('send', payload));
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('owner archive stays readable without company membership and carries no action permissions', () => {
  const archived = parseMultiplayerState({
    enabled: true,
    company: null,
    currentUser: bot.owner,
    reason:
      'Company collaboration is unavailable. Your existing guest conversations remain available to you.',
    ownedBots: [{ ...bot, access: 'owner' }],
    joinedBots: [],
    invitations: [],
    threads: [
      {
        ...thread,
        bot: { ...bot, access: 'owner' },
        status: 'revoked',
        canApprove: false,
        canSend: false,
        canCancel: false,
        canManageParticipants: false,
      },
    ],
  });
  assert.equal(archived.enabled, true);
  assert.equal(archived.company, null);
  assert.equal(archived.threads[0].canSend, false);
  assert.equal(archived.threads[0].canManageParticipants, false);
});

test('Requests counts incoming decisions and excludes drafts and outgoing conversations', () => {
  const invitation = {
    id: 'invite',
    bot,
    invitee: thread.requester,
    invitedBy: bot.owner,
    access: 'request' as const,
    status: 'pending' as const,
    createdAt: 1,
    expiresAt: 100,
  };
  const state = {
    invitations: [invitation, { ...invitation, id: 'accepted', status: 'accepted' as const }],
    threads: [
      { ...thread, id: 'incoming', canApprove: true },
      { ...thread, id: 'draft', status: 'draft' as const, canApprove: true },
      { ...thread, id: 'waiting', canApprove: false },
      { ...thread, id: 'closed', status: 'closed' as const, canApprove: true },
      { ...thread, id: 'open', status: 'open' as const, canApprove: false },
    ],
  };
  assert.equal(multiplayerInboxCount(state), 2);
  assert.equal(multiplayerInboxCount(undefined), 0);
  assert.equal(multiplayerInboxCount({ invitations: [], threads: [thread] }), 0);
});
test('shared roster previews use only the latest authorized summary for that bot', () => {
  const summaries = [
    { ...thread, id: 'old', updatedAt: 5, lastMessage: 'Older visible reply' },
    { ...thread, id: 'new', updatedAt: 10, lastMessage: '**Latest**\n visible reply' },
    {
      ...thread,
      id: 'other',
      bot: { ...bot, id: 'another-bot' },
      updatedAt: 50,
      lastMessage: 'Other bot history',
    },
    {
      ...thread,
      id: 'owner-only',
      bot: { ...bot, access: 'owner' as const },
      updatedAt: 60,
      lastMessage: 'Personal owner history',
    },
    {
      ...thread,
      id: 'revoked',
      status: 'revoked' as const,
      updatedAt: 70,
      lastMessage: 'Revoked history',
    },
    {
      ...thread,
      id: 'expired',
      status: 'expired' as const,
      updatedAt: 80,
      lastMessage: 'Expired history',
    },
    {
      ...thread,
      id: 'no-access',
      bot: { ...bot, access: 'none' as const },
      updatedAt: 90,
      lastMessage: 'Not authorized',
    },
  ];
  const activity = sharedBotActivity(bot, summaries);
  assert.equal(activity.thread?.id, 'new');
  assert.equal(activity.preview, 'Latest visible reply');
  assert.equal(sharedBotActivity(bot, []).preview, 'Requests only');
  assert.equal(sharedBotActivity({ ...bot, access: 'chat' }, []).preview, 'Can chat');
});
test('one roster admits joined foreign bots only and searches names or owners', () => {
  const joined = { ...bot, joined: true };
  const candidates = [
    joined,
    { ...joined, id: 'own', access: 'owner' as const },
    { ...joined, id: 'private', visibility: 'private' as const },
    { ...joined, id: 'unavailable', access: 'none' as const },
    { ...joined, id: 'not-joined', joined: false },
  ];
  assert.deepEqual(visibleSharedBots(candidates, ''), [joined]);
  assert.deepEqual(visibleSharedBots(candidates, '  ALICE '), [joined]);
  assert.deepEqual(visibleSharedBots(candidates, 'atlas'), [joined]);
  assert.deepEqual(visibleSharedBots(candidates, 'missing'), []);
});

test('sidebar offers People and keeps the combined count only on Requests', async () => {
  const { readFile } = await import('node:fs/promises'),
    { createRequire } = await import('node:module'),
    { pathToFileURL } = await import('node:url');
  const { transformWithOxc } = await import('vite'),
    { renderToStaticMarkup } = await import('react-dom/server'),
    { isValidElement } = await import('react');
  const require = createRequire(import.meta.url);
  let source = await readFile(
    new URL('../web/features/multiplayer/MultiplayerSidebar.tsx', import.meta.url),
    'utf8',
  );
  source = source
    .replace(
      /import \{[^}]+\} from 'lucide-react';/,
      'const Compass=()=>null,Inbox=()=>null,UsersRound=()=>null;',
    )
    .replace(
      "from './presentation'",
      `from ${JSON.stringify(new URL('../web/features/multiplayer/presentation.ts', import.meta.url).href)}`,
    )
    .replace("import './multiplayer.css';", '');
  const { code } = await transformWithOxc(
    `import React from ${JSON.stringify(pathToFileURL(require.resolve('react')).href)};\n${source}`,
    'multiplayer-sidebar.tsx',
    { jsx: { runtime: 'classic' } },
  );
  const module = await import(
      `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
    ),
    render: unknown = module.MultiplayerSidebar;
  assert.equal(typeof render, 'function');
  if (typeof render !== 'function') throw new Error('Missing sidebar renderer');
  const element: unknown = render({
    state: {
      enabled: true,
      company: bot.company,
      invitations: [{ status: 'pending' }],
      threads: [{ ...thread, canApprove: true }],
      joinedBots: [{ ...bot, joined: true }],
    },
    selected: null,
    onSelect: () => {},
  });
  assert.ok(isValidElement(element));
  const html = renderToStaticMarkup(element);
  assert.match(html, /aria-label="Explore company bots"/);
  assert.match(html, /aria-label="People"/);
  assert.match(html, /aria-label="Requests, 2 awaiting your response"/);
  assert.equal((html.match(/class="multiplayer-count"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /Coworkers|Atlas|bot-model-badge/);
});

test('unjoined bots with authorized conversations remain discoverable outside Requests', () => {
  assert.deepEqual(visibleSharedBots([], '', [thread]), [bot]);
  assert.deepEqual(visibleSharedBots([], 'alice', [{ ...thread, status: 'draft' }]), [bot]);
  assert.deepEqual(visibleSharedBots([], '', [{ ...thread, status: 'closed' }]), [bot]);
  assert.deepEqual(
    visibleSharedBots([], '', [
      { ...thread, status: 'revoked' },
      { ...thread, status: 'expired' },
    ]),
    [],
  );
  assert.deepEqual(
    visibleSharedBots([], '', [{ ...thread, bot: { ...bot, access: 'owner' } }]),
    [],
  );
  assert.deepEqual(visibleSharedBots([{ ...bot, joined: true, access: 'none' }], '', [thread]), []);
  assert.deepEqual(
    visibleSharedBots([{ ...bot, joined: true }], '', [thread, { ...thread, id: 'another' }]),
    [{ ...bot, joined: true }],
  );
});

test('archived bot conversations leave the sidebar list but stay reachable', () => {
  const summary = (id: string, updatedAt: number, archived = false) => ({
    ...thread,
    id,
    title: id,
    updatedAt,
    archived,
  });
  const threads = [
    summary('a', 1),
    summary('b', 6, true),
    summary('c', 5),
    summary('d', 4),
    summary('e', 3),
    summary('f', 2, true),
    { ...summary('other', 9), bot: { ...bot, id: 'other-bot' } },
  ];
  const ids = (items: { id: string }[]) => items.map((item) => item.id);
  const collapsed = botConversations(threads, bot.id);
  assert.deepEqual(ids(collapsed.visible), ['c', 'd', 'e']);
  assert.equal(collapsed.activeCount, 4);
  assert.deepEqual(ids(collapsed.archived), ['b', 'f']);
  assert.deepEqual(ids(botConversations(threads, bot.id, { expanded: true }).visible), [
    'c',
    'd',
    'e',
    'a',
  ]);
  // A selected older conversation stays visible; a selected archived one stays archived.
  assert.deepEqual(ids(botConversations(threads, bot.id, { selected: 'a' }).visible), [
    'c',
    'd',
    'e',
    'a',
  ]);
  assert.deepEqual(ids(botConversations(threads, bot.id, { selected: 'b' }).visible), [
    'c',
    'd',
    'e',
  ]);
  // A bot reached through a source thread lists it under the source bot too.
  assert.deepEqual(
    ids(
      botConversations([{ ...summary('sent', 1), sourceBot: { id: 'mine', name: 'Mine' } }], 'mine')
        .visible,
    ),
    ['sent'],
  );
});

test('thread summaries default to unarchived only when the server omits the field', () => {
  const { messages: _messages, artifacts: _artifacts, tasks: _tasks, ...summary } = thread;
  const { archived: _archived, ...legacy } = summary;
  const emptyState = () => ({
    enabled: true,
    company: bot.company,
    currentUser: thread.requester,
    ownedBots: [],
    joinedBots: [],
    invitations: [],
  });
  assert.equal(parseMultiplayerState({ ...emptyState(), threads: [legacy] }).threads[0].archived, false);
  assert.equal(
    parseMultiplayerState({ ...emptyState(), threads: [{ ...summary, archived: true }] }).threads[0]
      .archived,
    true,
  );
  assert.throws(() =>
    parseMultiplayerState({ ...emptyState(), threads: [{ ...summary, archived: 'yes' }] }),
  );
});

test('bot conversation rows offer archive controls and collapse archived rows', async () => {
  const { readFile } = await import('node:fs/promises'),
    { createRequire } = await import('node:module'),
    { pathToFileURL } = await import('node:url');
  const { transformWithOxc } = await import('vite'),
    { renderToStaticMarkup } = await import('react-dom/server'),
    React = await import('react');
  const require = createRequire(import.meta.url);
  let source = await readFile(
    new URL('../web/features/multiplayer/BotConversationRows.tsx', import.meta.url),
    'utf8',
  );
  source = source
    .replace("import { useState } from 'react';", '')
    .replace(
      /import \{[^}]+\} from 'lucide-react';/,
      'const Archive=()=>null,ArchiveRestore=()=>null;',
    )
    .replace(
      "from './presentation'",
      `from ${JSON.stringify(new URL('../web/features/multiplayer/presentation.ts', import.meta.url).href)}`,
    )
    .replace(
      "import { useArchiveThread } from './queries';",
      'const useArchiveThread=()=>({isPending:false,isError:false,mutate(){}});',
    );
  const { code } = await transformWithOxc(
    `import React,{useState} from ${JSON.stringify(pathToFileURL(require.resolve('react')).href)};\n${source}`,
    'bot-conversation-rows.tsx',
    { jsx: { runtime: 'classic' } },
  );
  const module: { BotConversationRows?: unknown } = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
  );
  const Rows = module.BotConversationRows;
  if (typeof Rows !== 'function') throw new Error('BotConversationRows was not exported');
  const summary = (id: string, archived = false, status = thread.status) => ({
    ...thread,
    id,
    title: `Slack DM: ${id}`,
    archived,
    status,
  });
  const render = (selected?: string) =>
    renderToStaticMarkup(
      React.createElement(Rows as React.FC<Record<string, unknown>>, {
        botId: bot.id,
        botName: bot.name,
        threads: [summary('open'), summary('hidden', true), summary('draft', false, 'draft')],
        selected,
        onSelect: () => {},
      }),
    );
  const html = render();
  assert.match(html, /aria-label="Archive Slack DM: open"/);
  assert.doesNotMatch(html, /Archive Slack DM: draft/);
  assert.doesNotMatch(html, /title="Slack DM: hidden"/);
  assert.match(html, /aria-expanded="false"[^>]*>Archived \(1\)</);
  // Opening an archived conversation expands its list and offers to unarchive it.
  const selected = render('hidden');
  assert.match(selected, /title="Slack DM: hidden"/);
  assert.match(selected, /aria-label="Unarchive Slack DM: hidden"/);
  assert.match(selected, /aria-expanded="true"[^>]*>Hide archived</);
});
