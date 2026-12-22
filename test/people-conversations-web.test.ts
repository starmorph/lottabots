import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activeMention,
  insertMention,
  mentionMarkdown,
  mentionMatches,
  mentionedBotId,
} from '../web/features/multiplayer/mentions.ts';
import {
  parsePeopleConversation,
  parsePeopleConversationCandidates,
  parsePeopleConversationList,
} from '../web/features/multiplayer/people-validation.ts';
import { typingLabel } from '../web/features/multiplayer/presentation.ts';

const atlas = { id: 'atlas', name: 'Atlas' },
  builder = { id: 'builder', name: 'Bot Builder' };

test('mentions only address a bot the person chose, while its token remains', () => {
  assert.deepEqual(activeMention('hey @at', 7), { start: 4, query: 'at' });
  assert.deepEqual(activeMention('@', 1), { start: 0, query: '' });
  assert.equal(activeMention('mail me@work', 12), null, 'mid-word @ is not a mention');
  assert.equal(activeMention('@atlas done', 11), null);
  assert.deepEqual(mentionMatches([atlas, builder], 'botb'), [builder]);
  assert.deepEqual(mentionMatches([atlas, builder], ''), [atlas, builder]);
  const inserted = insertMention('hey @at please', 7, { start: 4, query: 'at' }, atlas);
  assert.deepEqual(inserted, { text: 'hey @Atlas  please', caret: 11 });
  assert.equal(mentionedBotId(inserted.text, atlas), 'atlas');
  assert.equal(mentionedBotId('hey @Atlas', null), undefined, 'typed text never addresses a bot');
  assert.equal(mentionedBotId('hey there', atlas), undefined, 'deleting the token un-addresses');
});

test('the addressed mention renders as a pill link without enabling other markdown', () => {
  assert.equal(mentionMarkdown('@Atlas sum it up', atlas), '[@Atlas](#mention-atlas) sum it up');
  assert.equal(mentionMarkdown('no token here', atlas), 'no token here');
  assert.equal(mentionMarkdown('@Atlas', undefined), '@Atlas');
  assert.equal(
    mentionMarkdown('@A]b x', { id: 'odd id', name: 'A]b' }),
    '[@A\\]b](#mention-odd%20id) x',
  );
});

const person = { id: 'bob', label: 'Bob' };
const bot = {
  id: 'atlas',
  name: 'Atlas',
  owner: { id: 'alice', label: 'Alice' },
  company: { id: 'acme', name: 'Acme' },
  visibility: 'company',
  access: 'chat',
  description: '',
  policyRevision: 2,
  joined: true,
  ownerCanView: true,
  acceptsBotRequests: false,
};
const summary = {
  id: 'c1',
  kind: 'direct',
  title: 'Bob',
  members: [person, { id: 'me', label: 'Me' }],
  createdAt: 1,
  updatedAt: 2,
  lastMessage: 'hi',
  lastAuthor: person,
  unread: true,
  canSend: true,
};

test('people conversation responses are validated before rendering', () => {
  const list = parsePeopleConversationList({
    conversations: [{ ...summary, bots: [{ id: 'atlas', name: 'Atlas', threadId: 't1' }] }],
  });
  assert.equal(list.conversations[0].bots[0].threadId, 't1');
  const conversation = parsePeopleConversation({
    ...summary,
    bots: [{ bot, threadId: 't1', status: 'open', working: true, canAsk: true, note: '' }],
    messages: [
      {
        id: 'm1',
        kind: 'person',
        content: '@Atlas hi',
        createdAt: 3,
        author: person,
        to: { id: 'atlas', name: 'Atlas' },
      },
      {
        id: 'm2',
        kind: 'bot',
        content: 'Hello',
        createdAt: 4,
        author: null,
        bot: { id: 'atlas', name: 'Atlas' },
      },
    ],
  });
  assert.equal(conversation.bots[0].working, true);
  assert.throws(() => parsePeopleConversation(conversation, 'another-dm'), /identity/);
  assert.throws(() => parsePeopleConversation({ ...conversation, readTargetId: 12 }));
  assert.equal(
    parsePeopleConversation({ ...conversation, readTargetId: 'm1' }, 'c1').readTargetId,
    'm1',
  );
  assert.equal(conversation.typing, undefined, 'older servers send no typing field');
  assert.deepEqual(
    parsePeopleConversation({ ...summary, bots: [], messages: [], typing: [person] }).typing,
    [person],
  );
  assert.throws(() =>
    parsePeopleConversation({ ...summary, bots: [], messages: [], typing: [{ id: 1 }] }),
  );
  assert.deepEqual(conversation.messages[0].to, { id: 'atlas', name: 'Atlas' });
  assert.throws(() =>
    parsePeopleConversation({
      ...summary,
      bots: [],
      messages: [{ ...conversation.messages[0], kind: 'owner' }],
    }),
  );
  assert.throws(() =>
    parsePeopleConversationList({ conversations: [{ ...summary, bots: [], unread: 'yes' }] }),
  );
  assert.throws(() =>
    parsePeopleConversationCandidates({
      bots: [{ bot: { ...bot, ownerCanView: false }, eligible: true, reason: '' }],
    }),
  );
});

test('bot threads behind a people conversation are never listed as separate chats', async () => {
  const { hideConversationThreads } = await import('../web/features/multiplayer/presentation.ts');
  const thread = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, canApprove: false, status: 'open', ...extra }) as never;
  const state = {
    threads: [
      thread('own'),
      thread('shared'),
      thread('approve', { canApprove: true, status: 'pending' }),
    ],
  };
  const conversations = [{ bots: [{ threadId: 'shared' }, { threadId: 'approve' }, {}] }];
  assert.deepEqual(
    hideConversationThreads(state, conversations).threads.map((item: { id: string }) => item.id),
    ['own', 'approve'],
  );
  assert.equal(hideConversationThreads(state, []), state);
});

test('typing labels name up to two people by first name', () => {
  assert.equal(typingLabel([{ label: 'Maya Lin' }]), 'Maya is typing…');
  assert.equal(
    typingLabel([{ label: 'Maya Lin' }, { label: 'Jordan' }]),
    'Maya and Jordan are typing…',
  );
  assert.equal(
    typingLabel([{ label: 'A' }, { label: 'B' }, { label: 'C' }]),
    'Several people are typing…',
  );
});

test('editing a selected mention into a different name or an email does not address the bot', () => {
  for (const text of [
    '@AtlasPro hi',
    'contact me@Atlas.example',
    '@Atlas_2',
    '@Atlas-2',
    '@Atlasé',
  ]) {
    assert.equal(mentionedBotId(text, atlas), undefined);
    assert.equal(mentionMarkdown(text, atlas), text);
  }
  assert.equal(mentionedBotId('Hey @Bot Builder, please help', builder), builder.id);
  assert.equal(
    mentionMarkdown('me@Atlas.com @Atlas!', atlas),
    'me@Atlas.com [@Atlas](#mention-atlas)!',
  );
});
