import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import type {
  MultiplayerBot,
  MultiplayerState,
  MultiplayerThreadSummary,
} from '../shared/contracts/multiplayer.ts';
const original = await readFile(
  new URL('../web/features/multiplayer/MultiplayerHub.tsx', import.meta.url),
  'utf8',
);
const source = original.replace(/^import\s[\s\S]*?;\n/gm, '').replace(/^import ['"].*;\n/gm, '');
const prelude = `
import React,{useState,useEffect} from ${JSON.stringify(import.meta.resolve('react'))};
import {accessLabel,threadStatusLabel,hideConversationThreads,needsApproval} from ${JSON.stringify(new URL('../web/features/multiplayer/presentation.ts', import.meta.url).href)};
let state;export const configure=value=>{state=value};
const useMultiplayerState=()=>({data:state,isPending:!state}),useMultiplayerDirectory=()=>({data:{bots:[]}}),useRefreshMultiplayer=()=>async()=>{};
const usePrivateSession=()=>({scope:{identity:{user:{id:"me"}}}}),useRequestIdentity=()=>({}),useMutation=()=>({isPending:false});
const Icon=()=>null,Avatar=()=>null,SharedBotBadge=()=>null,BotModelBadge=()=>null,ArrowLeft=()=>null,MoreHorizontal=()=>null,Search=()=>null,UsersRound=()=>null,SelectField=()=>null;
const LoadingLabel=({children})=>children;
const PeopleDirectory=()=>React.createElement('p',null,'Company people directory');
const PeopleConversation=({id,viewerId})=>React.createElement('p',null,'Direct '+id+' for '+viewerId),PeopleConversationRows=()=>null;
const usePeopleConversations=()=>({data:{conversations:[]}}),useStartPeopleConversation=()=>({isPending:false});
let conversationBack; export const backFromConversation=()=>conversationBack();
const MultiplayerConversation=({onBotProfile,onBack})=>{conversationBack=onBack;return React.createElement('p',null,onBotProfile?'Profile navigation available':'Missing profile navigation')};
`;
const { code } = await transformWithOxc(prelude + source, 'hub-navigation.tsx', {
  jsx: { runtime: 'classic' },
});
const loaded = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const configure: unknown = loaded.configure,
  render: unknown = loaded.MultiplayerHub;
const bot: MultiplayerBot = {
  id: 'atlas',
  name: 'Atlas',
  owner: { id: 'alice', label: 'Alice' },
  company: { id: 'co', name: 'Company' },
  visibility: 'company',
  access: 'request',
  description: '',
  policyRevision: 1,
  joined: false,
  ownerCanView: true,
  acceptsBotRequests: true,
};
function thread(
  id: string,
  status: MultiplayerThreadSummary['status'],
  canApprove = false,
): MultiplayerThreadSummary {
  return {
    id,
    bot,
    title: id,
    requester: { id: 'me', label: 'Me' },
    participants: [],
    status,
    createdAt: 1,
    updatedAt: 2,
    expiresAt: Number.MAX_SAFE_INTEGER,
    lastMessage: `${id} preview`,
    ownerCanView: true,
    canApprove,
    canSend: false,
    canCancel: false,
    canManageParticipants: false,
    archived: false,
  };
}
const state: MultiplayerState = {
  enabled: true,
  company: bot.company,
  currentUser: { id: 'me', label: 'Me' },
  ownedBots: [],
  joinedBots: [],
  invitations: [],
  threads: [],
};
function markup(
  current: MultiplayerState | undefined,
  view: { kind: 'inbox' | 'directory' | 'people'; personId?: string } | { kind: 'bot' | 'thread' | 'conversation'; id: string; compose?: 'request' },
  onSelect: (view: {kind: string; id?: string}) => void = () => {},
  ownedBotIds: string[] = [],
) {
  if (typeof configure !== 'function' || typeof render !== 'function')
    throw new Error('Missing hub');
  configure(current);
  const renderHub = render;
  function Harness() {
    const element: unknown = renderHub({
      view,
      onSelect,
      ownedBotIds,
      onBack() {},
      artifacts: [],
    });
    assert.ok(isValidElement(element));
    return element;
  }
  return renderToStaticMarkup(createElement(Harness));
}
test('Requests shows pending invitations and recipient approvals, never drafts or conversation history', () => {
  const html = markup(
    {
      ...state,
      invitations: [
        {
          id: 'invite',
          bot: { ...bot, name: 'Invited bot' },
          invitee: state.currentUser!,
          invitedBy: bot.owner,
          access: 'chat',
          status: 'pending',
          createdAt: 1,
          expiresAt: 100,
        },
      ],
      threads: [
        thread('Prepared draft', 'draft', true),
        thread('Incoming work', 'pending', true),
        thread('Sent request', 'pending'),
        thread('Active chat', 'open'),
        thread('Past chat', 'closed'),
      ],
    },
    { kind: 'inbox' },
  );
  assert.match(html, />Requests</);
  assert.match(html, /Invited bot/);
  assert.match(html, /Incoming work/);
  assert.doesNotMatch(
    html,
    /Prepared draft|Sent request|Active chat|Past chat|Ongoing conversations|Past conversations/,
  );
});
test('unjoined target bot resolves from authorized threads and lists prepared and past conversations', () => {
  const html = markup(
    { ...state, threads: [thread('Prepared draft', 'draft', true), thread('Past chat', 'closed')] },
    { kind: 'bot', id: bot.id },
  );
  assert.match(html, />Atlas</);
  assert.match(html, /Prepared draft/);
  assert.match(html, /Past chat/);
  assert.doesNotMatch(html, /This bot is unavailable/);
});
test('owned fallback is a plain conversation archive without duplicate bot overview or settings', () => {
  const source = { ...bot, id: 'builder', name: 'Bot builder', access: 'owner' as const };
  const html = markup(
    {
      ...state,
      ownedBots: [source],
      threads: [
        {
          ...thread('Outgoing draft', 'draft', true),
          sourceBot: { id: source.id, name: source.name },
        },
      ],
    },
    { kind: 'bot', id: source.id },
  );
  assert.match(html, /Outgoing draft/);
  assert.match(html, /Back to your bots/);
  assert.match(html, />Conversations</);
  assert.doesNotMatch(html, /Bot details|Managed by|Access &amp; collaboration settings|You can see every guest|Ask through my bot/);
});
test('owner archive profile stays readable without company access or mutation controls', () => {
  const owner = { ...bot, access: 'owner' as const };
  const archive = {
    ...state,
    company: null,
    threads: [{ ...thread('Archived conversation', 'closed'), bot: owner }],
  };
  const html = markup(archive, { kind: 'bot', id: bot.id });
  assert.match(html, /Archived conversation/);
  assert.doesNotMatch(
    html,
    /New conversation|Access &amp; collaboration settings|Ask through my bot|Leave bot/,
  );
  assert.match(
    markup(archive, { kind: 'thread', id: 'Archived conversation' }),
    /Profile navigation available/,
  );
  const requests = markup(archive, { kind: 'inbox' });
  assert.doesNotMatch(requests, /Archived conversation/);
  assert.match(requests, /View bots’ conversation archives/);
});

test('thread back navigation prefers an owned source, then its target bot', () => {
  const back: unknown = loaded.backFromConversation;
  assert.equal(typeof back, 'function');
  if (typeof back !== 'function') throw new Error('Missing back control');
  const selections: Array<{kind: string; id?: string}> = [];
  const outgoing = {...thread('Outgoing', 'open'), sourceBot: {id:'builder', name:'Bot builder'}};
  markup({...state, threads:[outgoing]}, {kind:'thread', id:outgoing.id}, view=>selections.push(view), ['builder']);
  back();
  assert.deepEqual(selections.pop(), {kind:'bot',id:'builder'});
  const received = {...outgoing, bot:{...bot, access:'owner' as const}};
  markup({...state, threads:[received]}, {kind:'thread', id:received.id}, view=>selections.push(view), [bot.id]);
  back();
  assert.deepEqual(selections.pop(), {kind:'bot',id:bot.id}, 'a coworker source must not capture the owner back action');
  markup({...state, threads:[outgoing]}, {kind:'thread', id:outgoing.id}, view=>selections.push(view));
  back();
  assert.deepEqual(selections.pop(), {kind:'bot',id:bot.id}, 'foreign direct navigation returns to its authorized profile');
});

test('People is company gated and requesting help opens the existing reviewable composer', () => {
  assert.match(markup(state, {kind:'people'}), /Company people directory/);
  assert.doesNotMatch(markup({...state,company:null}, {kind:'people'}), /Company people directory/);
  assert.match(markup(state, {kind:'people'}), /aria-label="Back to your bots"/);
  assert.match(markup(state, {kind:'people',personId:'alice'}), /aria-label="Back to people"/, 'a person returns to the list through the one header back button');
  const html = markup({...state, threads:[thread('Earlier request','closed')]}, {kind:'bot',id:bot.id,compose:'request'});
  assert.match(html, /Exact request to share/);
  assert.match(html, /Send request/);
  assert.match(html, /recipient owner must approve/);
  assert.doesNotMatch(markup({...state,joinedBots:[{...bot,acceptsBotRequests:false}]}, {kind:'bot',id:bot.id,compose:'request'}), /Exact request to share/);
});

test('direct chats load independently of the collaboration sidebar and respect a lost company', () => {
  const view = {kind:'conversation',id:'chat'} as const;
  assert.match(markup(undefined,view),/Direct chat for me/);
  assert.match(markup(state,view),/Direct chat for me/);
  assert.doesNotMatch(markup({...state,company:null},view),/Direct chat/);
});
