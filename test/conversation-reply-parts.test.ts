import test from 'node:test';
import assert from 'node:assert/strict';
import {
  actionableReply,
  joinedReply,
  visibleUnreadMessage,
  conversationMessages,
  queuedMessages,
  type PendingMessage,
} from '../web/lib/conversation-messages.ts';
import type { Bot, Chat, Task } from '../shared/contracts/workspace.ts';

const baseId = 'reply-task-3';
const marker = '<!-- reply-break -->';

void test('an unread divider closes the preceding reply group as well as opening the next', () => {
  const messages: Chat[] = ['first', 'second', 'new', 'last'].map((id) => ({
    id,
    taskId: 'reply-task',
    kind: 'assistant',
    content: id,
    time: 10,
  }));
  const groups = messages.map((message, index) => ({
    before: joinedReply(messages[index - 1], message, 'new'),
    after: joinedReply(message, messages[index + 1], 'new'),
  }));
  assert.deepEqual(groups, [
    { before: false, after: true },
    { before: true, after: false },
    { before: false, after: true },
    { before: true, after: false },
  ]);
});

void test('unrelated replies and taskless notifications do not merge into one bubble group', () => {
  const earlier: Chat = { id: 'earlier', kind: 'assistant', content: 'Earlier', time: 1 };
  const later: Chat = { id: 'later', kind: 'assistant', content: 'Later', time: 2 };
  assert.equal(joinedReply(earlier, later), false);
  assert.equal(joinedReply({ ...earlier, taskId: 'one' }, { ...later, taskId: 'two' }), false);
  assert.equal(joinedReply({ ...earlier, taskId: 'one' }, { ...later, taskId: 'one' }), true);
  assert.equal(
    joinedReply({ ...earlier, taskId: 'one' }, { ...later, kind: 'user', taskId: 'one' }),
    false,
  );
});

function fixture(text: string): Bot {
  const task: Task = {
    id: 'task',
    prompt: 'Explain the implementation',
    status: 'running',
    createdAt: 10,
    startedAt: 20,
    artifactIds: [],
    parentId: null,
    partialReply: { id: baseId, text, updatedAt: 30, turn: 3, state: 'streaming' },
  };
  return {
    id: 'bot',
    name: 'Scout',
    instructions: '',
    color: 'purple',
    paused: false,
    toolPolicyRevision: 1,
    enabledTools: [],
    desktop: null,
    chats: [],
    tasks: [task],
    events: [],
  };
}
function setText(bot: Bot, text: string) {
  const partial = bot.tasks[0].partialReply;
  assert.ok(partial);
  bot.tasks[0].partialReply = { ...partial, text };
}

void test('explicit semantic breaks create stable parts while only the last visible part streams', () => {
  const bot = fixture(`First finding.\n\n${marker}\n\nSecond finding.`);
  const first = conversationMessages(bot);
  assert.deepEqual(
    first.map((chat) => [chat.id, chat.content, chat.streamState]),
    [
      [baseId, 'First finding.', 'complete'],
      [`${baseId}-part-1`, 'Second finding.', 'streaming'],
    ],
  );
  assert.ok(first.every((chat) => chat.taskId === 'task' && chat.time === 20));
  assert.ok(first.every((chat) => actionableReply(bot.chats, chat.id) === undefined));
  setText(
    bot,
    `First finding.\n\n${marker}\n\nSecond finding. More detail.\n\n${marker}\n\nThird point.`,
  );
  const extended = conversationMessages(bot);
  assert.deepEqual(extended[0], first[0]);
  assert.equal(extended[1].id, first[1].id);
  assert.equal(extended[1].streamState, 'complete');
  assert.equal(extended[2].id, `${baseId}-part-2`);
  assert.equal(extended[2].streamState, 'streaming');
  assert.deepEqual(bot.chats, []);
});

void test('delimiter token prefixes never leak into live reply text or create empty messages', () => {
  const bot = fixture('First finding.');
  for (let length = 1; length <= marker.length; length++) {
    setText(bot, `First finding.\n\n${marker.slice(0, length)}`);
    const messages = conversationMessages(bot);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].content, 'First finding.');
    assert.equal(messages[0].id, baseId);
  }
  setText(bot, `${marker}\n\n${marker}\n\n`);
  assert.deepEqual(conversationMessages(bot), []);
  setText(bot, `First finding.\n\n${marker}\n\nN`);
  assert.deepEqual(
    conversationMessages(bot).map((chat) => chat.content),
    ['First finding.', 'N'],
  );
});

void test('headings, long paragraphs and marker examples inside Markdown code do not invent replies', () => {
  const source = `# Heading\n\n${'Long paragraph. '.repeat(1200)}\n\n## Another heading\n\n\`\`\`html\n${marker}\n\`\`\`\n\n    ${marker}\n\nInline \`${marker}\` example.`;
  const bot = fixture(source);
  const messages = conversationMessages(bot);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, baseId);
  assert.equal(messages[0].content, source);
});

void test('persisted parts replace their virtual IDs and enable actions without duplicating a stale stream tail', () => {
  const bot = fixture(
    `First finding.\n\n${marker}\n\nSecond finding.\n\n${marker}\n\nRejected trailing text.`,
  );
  const virtual = conversationMessages(bot);
  const first: Chat = { ...virtual[0], streamState: 'complete', reactions: ['👍'] };
  const second: Chat = {
    ...virtual[1],
    streamState: 'complete',
    artifactIds: ['artifact'],
    replyTo: { id: 'quoted', kind: 'assistant', content: 'Earlier response' },
  };
  bot.chats = [first, second];
  bot.sidebar = { unread: true, unreadFromId: second.id };
  const confirmed = conversationMessages(bot);
  assert.deepEqual(confirmed, [first, second]);
  assert.equal(confirmed[0].id, virtual[0].id);
  assert.equal(confirmed[1].id, virtual[1].id);
  assert.equal(
    confirmed.find((chat) => chat.id === bot.sidebar?.unreadFromId),
    second,
  );
  assert.equal(actionableReply(bot.chats, first.id), first);
  assert.equal(actionableReply(bot.chats, second.id), second);
  bot.tasks[0].status = 'completed';
  assert.deepEqual(conversationMessages(bot), confirmed);
});

void test('stopped tasks use only persisted interrupted parts and never resurrect virtual content', () => {
  const bot = fixture(`First finding.\n\n${marker}\n\nPartial second finding.`);
  const virtual = conversationMessages(bot);
  bot.tasks[0].status = 'interrupted';
  assert.deepEqual(conversationMessages(bot), []);
  bot.chats = [
    { ...virtual[0], streamState: 'complete' },
    { ...virtual[1], streamState: 'interrupted' },
    { id: 'notice', time: 40, kind: 'system', content: 'Task stopped', taskId: 'task' },
  ];
  assert.deepEqual(conversationMessages(bot), bot.chats);
  assert.equal(actionableReply(bot.chats, virtual[1].id), bot.chats[1]);
  assert.equal(actionableReply(bot.chats, 'notice'), undefined);
  bot.tasks[0].status = 'running';
  bot.chats = [];
  bot.paused = true;
  assert.deepEqual(conversationMessages(bot), []);
});

void test('optimistic submissions retain correlation, quotes and files alongside split replies', () => {
  const bot = fixture(`First.\n\n${marker}\n\nSecond.`);
  const pending: PendingMessage = {
    id: 'pending:request',
    kind: 'user',
    content: 'Follow up',
    time: 50,
    clientRequestId: 'request',
    artifactIds: ['file'],
    replyTo: { id: 'old-reply', kind: 'assistant', content: 'Old reply' },
  };
  // Sent during a running task, it waits in the queue rather than splitting the live reply.
  assert.equal(conversationMessages(bot, [pending]).length, 2);
  assert.deepEqual(queuedMessages(bot, [pending]), [{ chat: pending }]);
  const saved = { ...pending, id: 'user-saved', taskId: 'followup' };
  bot.chats = [saved];
  assert.equal(
    conversationMessages(bot, [pending]).filter((chat) => chat.kind === 'user').length,
    1,
  );
  assert.equal(actionableReply(bot.chats, saved.id), undefined);
});

void test('saved outputs move to the completed reply without duplicate cards or persisted mutations', () => {
  const bot = fixture('');
  const saved: Chat = {
    id: 'saved',
    time: 1,
    taskId: 'task',
    kind: 'artifact',
    content: 'Saved files',
    artifactIds: ['png', 'svg'],
  };
  bot.chats = [saved];
  assert.deepEqual(conversationMessages(bot), [saved]);
  const reply: Chat = {
    id: 'reply',
    time: 2,
    taskId: 'task',
    kind: 'assistant',
    content: 'Here it is',
    artifactIds: ['png'],
  };
  bot.chats.push(reply);
  assert.deepEqual(conversationMessages(bot), [{ ...saved, artifactIds: ['svg'] }, reply]);
  reply.artifactIds = ['png', 'svg'];
  assert.deepEqual(conversationMessages(bot), [reply]);
  assert.deepEqual(saved.artifactIds, ['png', 'svg']);
  reply.taskId = 'other-task';
  assert.deepEqual(conversationMessages(bot), [saved, reply]);
  reply.taskId = 'task';
  reply.streamState = 'streaming';
  assert.deepEqual(conversationMessages(bot), [saved, reply]);
});

void test('unread positions follow a collapsed save event to its visible reply', () => {
  const earlier: Chat = { id: 'earlier', kind: 'assistant', content: 'Earlier reply', time: 0 };
  const saved: Chat = { id: 'saved', kind: 'artifact', content: 'Saved file', time: 1 };
  const reply: Chat = { id: 'reply', kind: 'assistant', content: 'Image', time: 2 };
  assert.equal(visibleUnreadMessage([earlier, saved, reply], [earlier, reply], saved.id), reply.id);
  assert.equal(
    visibleUnreadMessage([earlier, saved, reply], [earlier, reply], earlier.id),
    earlier.id,
  );
});
