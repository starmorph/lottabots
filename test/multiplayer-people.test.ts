import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { act, createElement, isValidElement } from 'react';
import { parseHTML } from 'linkedom';
import { transformWithOxc } from 'vite';
import type {
  MultiplayerBot,
  MultiplayerState,
  MultiplayerPerson,
} from '../shared/contracts/multiplayer.ts';

const original = await readFile(
  new URL('../web/features/multiplayer/PeopleDirectory.tsx', import.meta.url),
  'utf8',
);
const source = original.replace(/^import\s[\s\S]*?;\n/gm, '');
const prelude = `
import React,{useEffect,useState} from ${JSON.stringify(import.meta.resolve('react'))};
let harness; export const configure=value=>{harness=value};
const useMultiplayerPeople=(query)=>{harness.search=query;return harness.people};
const useMultiplayerDirectory=(query,enabled,ownerId)=>{if(enabled)harness.ownerId=ownerId;return harness.directory};
const Avatar=()=>null,Bot=()=>null,Search=()=>null,UsersRound=()=>null,MessageCircle=()=>null,SendHorizontal=()=>null;
const PersonAvatar=()=>null,ConversationFaces=()=>null;
const LoadingLabel=({children})=>children,accessLabel=()=> 'Can chat';
const BotAccessSettings=props=>{harness.sharing=props;return React.createElement('p',null,'Review invitation')};
const SelectField=props=>{harness.chooseBot=props.onChange;return React.createElement('p',null,props.label)};
`;
const { code } = await transformWithOxc(prelude + source, 'people-test.tsx', {
  jsx: { runtime: 'classic' },
});
const loaded = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const configure: unknown = loaded.configure,
  component: unknown = loaded.PeopleDirectory;
const alice = { id: 'alice', label: 'Alice Nguyen' },
  bob = { id: 'bob', label: 'Bob Jones' },
  me = { id: 'me', label: 'Me' };
const bot: MultiplayerBot = {
  id: 'atlas',
  name: 'Atlas',
  owner: alice,
  company: { id: 'co', name: 'Acme' },
  visibility: 'company',
  access: 'chat',
  description: 'Research help',
  policyRevision: 1,
  joined: false,
  ownerCanView: true,
  acceptsBotRequests: true,
};
const state: MultiplayerState = {
  enabled: true,
  company: bot.company,
  currentUser: me,
  ownedBots: [
    { ...bot, id: 'mine', name: 'My bot', owner: me, access: 'owner', visibility: 'private' },
  ],
  joinedBots: [],
  invitations: [],
  threads: [],
};

test('People opens a coworker profile, scopes discovery, routes requests and prefills sharing without sending', async () => {
  if (typeof configure !== 'function' || typeof component !== 'function')
    throw new Error('Missing People component');
  const render = component;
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
  const selections: unknown[] = [];
  const harness: {
    people: { data: { people: MultiplayerPerson[] }; error?: Error; isPending?: boolean };
    directory: { data: { bots: MultiplayerBot[] }; error?: Error };
    ownerId?: string;
    sharing?: { botId: string; initialPerson: MultiplayerPerson };
    chooseBot?: (id: string) => void;
  } = {
    people: { data: { people: [me, alice, bob] } },
    directory: { data: { bots: [bot, { ...bot, id: 'bobs', name: 'Bob secret', owner: bob }] } },
  };
  configure(harness);
  let personId: string | undefined;
  function Harness() {
    const element: unknown = render({
      state,
      personId,
      onSelect: (view: { kind: string; personId?: string }) => {
        selections.push(view);
        if (view.kind === 'people') personId = view.personId;
      },
    });
    assert.ok(isValidElement(element));
    return element;
  }
  const paint = async () => {
    await act(async () => root.render(createElement(Harness)));
  };
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === label,
    );
    assert.ok(button, `Missing button: ${label}`);
    await act(async () => button.dispatchEvent(new window.Event('click', { bubbles: true })));
  };
  try {
    await paint();
    assert.equal(host.querySelectorAll('.people-row').length, 2, 'self is excluded');
    assert.doesNotMatch(host.textContent ?? '', /Acme/, 'the company is not repeated per person');
    assert.equal(host.querySelector('.people-row-meta')?.textContent, '1 bot');
    const searchBox = host.querySelector('input[aria-label="Search people"]');
    assert.ok(searchBox);
    const loaded = harness.people;
    harness.people = { ...loaded, isPending: true };
    await paint();
    assert.equal(
      host.querySelector('input[aria-label="Search people"]'),
      searchBox,
      'loading keeps the same search input mounted so typing never loses focus',
    );
    harness.people = loaded;
    await paint();
    const first = host.querySelector('.people-row');
    assert.ok(first);
    await act(async () => first.dispatchEvent(new window.Event('click', { bubbles: true })));
    assert.deepEqual(selections.shift(), { kind: 'people', personId: alice.id });
    await paint();
    assert.equal(harness.ownerId, alice.id);
    assert.equal(host.querySelector('.people-search'), null, 'profile has no second search');
    assert.match(host.textContent ?? '', /Atlas/);
    assert.doesNotMatch(host.textContent ?? '', /Bob secret/);
    await click('Request help');
    assert.deepEqual(selections, [
      { kind: 'bot', id: 'atlas', ownerId: alice.id, compose: 'request' },
    ]);
    await click('Share a bot');
    assert.ok(harness.chooseBot);
    await act(async () => harness.chooseBot?.('mine'));
    assert.deepEqual(harness.sharing, { botId: 'mine', initialPerson: alice });
    assert.match(host.textContent ?? '', /Choose Invited people and save/);
    await click('Cancel');
    assert.doesNotMatch(host.textContent ?? '', /Choose Invited people and save/);
    harness.directory = { data: { bots: [] } };
    await paint();
    assert.match(host.textContent ?? '', /Alice Nguyen hasn’t shared any bots with you/);
    await click('Share a bot');
    assert.match(host.textContent ?? '', /Share a bot with Alice Nguyen/);
    personId = undefined;
    await paint();
    assert.equal(host.querySelectorAll('.people-row').length, 2);
    assert.equal(host.querySelector('.people-row-meta'), null, 'no count for people without bots');
    harness.people.error = new Error('Company access changed');
    await paint();
    assert.match(host.textContent ?? '', /Company access changed/);
    assert.doesNotMatch(
      host.textContent ?? '',
      /Alice Nguyen|Bob Jones/,
      'stale data is hidden after a failed authorization read',
    );
    delete harness.people.error;
    harness.people.data.people = [me];
    await paint();
    assert.match(host.textContent ?? '', /No other company members/);
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('People leads with conversations: recent list, Message per coworker, and a first-message box', async () => {
  if (typeof configure !== 'function' || typeof component !== 'function')
    throw new Error('Missing People component');
  const render = component;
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
  configure({ people: { data: { people: [me, alice, bob] } }, directory: { data: { bots: [] } } });
  const selections: unknown[] = [];
  const messages: [string, string | undefined][] = [];
  const conversations = [
    {
      id: 'c-bob',
      kind: 'direct',
      title: 'Bob Jones',
      members: [me, bob],
      bots: [],
      createdAt: 1,
      updatedAt: Date.now() - 120_000,
      lastMessage: 'see you then',
      lastAuthor: bob,
      unread: true,
      canSend: true,
    },
  ];
  let personId: string | undefined;
  function Harness() {
    const element: unknown = render({
      state,
      personId,
      conversations,
      onSelect: (view: unknown) => selections.push(view),
      onMessage: async (person: MultiplayerPerson, first?: string) => {
        messages.push([person.id, first]);
      },
    });
    assert.ok(isValidElement(element));
    return element;
  }
  const paint = async () => act(async () => root.render(createElement(Harness)));
  const press = async (element: Element | null | undefined) => {
    assert.ok(element);
    await act(async () => element.dispatchEvent(new window.Event('click', { bubbles: true })));
  };
  try {
    await paint();
    const recent = host.querySelector('.people-recent');
    assert.match(recent?.textContent ?? '', /Bob Jones.*Bob: see you then.*2m/s);
    assert.ok(recent?.querySelector('.people-unread-dot'));
    await press(recent?.querySelector('button'));
    assert.deepEqual(selections.shift(), { kind: 'conversation', id: 'c-bob' });
    await press(host.querySelector('[aria-label="Message Alice Nguyen"]'));
    assert.deepEqual(messages.shift(), [alice.id, undefined]);
    assert.equal(selections.length, 0, 'Message does not also open the profile');

    personId = alice.id;
    await paint();
    assert.match(host.textContent ?? '', /first message starts the conversation/);
    assert.equal(host.textContent?.includes('Open conversation'), false);
    const box = host.querySelector('textarea');
    assert.ok(box);
    const reactProps = Object.entries(box).find(([key]) => key.startsWith('__reactProps'))?.[1] as
      | { onChange?: (event: { target: { value: string } }) => void }
      | undefined;
    await act(async () => reactProps?.onChange?.({ target: { value: '  Lunch?  ' } }));
    await act(async () =>
      host
        .querySelector('form')
        ?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })),
    );
    assert.deepEqual(messages.shift(), [alice.id, 'Lunch?']);

    personId = bob.id;
    await paint();
    assert.match(host.textContent ?? '', /Bob: see you then/);
    await press(
      [...host.querySelectorAll('button')].find((item) => item.textContent === 'Open conversation'),
    );
    assert.deepEqual(messages.shift(), [bob.id, undefined]);
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
