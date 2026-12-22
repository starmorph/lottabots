import test from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './helpers/model-database.ts';
import { activeTask } from '../web/lib/conversation-activity.ts';
import { TaskRuntime } from '../src/runtime/tasks.ts';
import { RuntimeGuard } from '../src/runtime/guard.ts';
import { orderQueuedPrompts, queuedTasks } from '../shared/contracts/task-queue.ts';
import {
  conversationMessages,
  queuedMessages,
  type PendingMessage,
} from '../web/lib/conversation-messages.ts';
import type { Bot, Chat, Task } from '../shared/contracts/workspace.ts';

const task = (id: string, status: string, extra: Partial<Task> = {}): Task => ({
  id,
  prompt: id,
  status,
  createdAt: 1,
  artifactIds: [],
  parentId: null,
  ...extra,
});
const chat = (id: string, kind: string, time: number, taskId?: string): Chat => ({
  id,
  kind,
  content: id,
  time,
  ...(taskId ? { taskId } : {}),
});
function bot(chats: Chat[], tasks: Task[], paused = false): Bot {
  return {
    id: 'bot',
    name: 'Scout',
    instructions: '',
    color: 'purple',
    paused,
    toolPolicyRevision: 1,
    enabledTools: [],
    desktop: null,
    chats,
    tasks,
    events: [],
  };
}

void test('messages sent during a task wait in the queue instead of splitting the current reply', () => {
  const working = bot(
    [
      chat('ask-a', 'user', 10, 'a'),
      chat('ask-b', 'user', 20, 'b'),
      chat('ask-c', 'user', 30, 'c'),
    ],
    [task('a', 'running', { startedAt: 11 }), task('b', 'queued'), task('c', 'queued')],
  );
  assert.deepEqual(
    conversationMessages(working).map((message) => message.id),
    ['ask-a'],
  );
  assert.deepEqual(
    queuedMessages(working).map((item) => [item.chat.id, item.taskId]),
    [
      ['ask-b', 'b'],
      ['ask-c', 'c'],
    ],
  );
});

void test('an idle bot keeps its next message in the conversation while it starts', () => {
  const idle = bot([chat('ask-a', 'user', 10, 'a')], [task('a', 'queued')]);
  assert.deepEqual(
    conversationMessages(idle).map((message) => message.id),
    ['ask-a'],
  );
  assert.deepEqual(queuedMessages(idle), []);
  // A paused bot runs nothing, so even its first waiting message is queued.
  assert.deepEqual(
    queuedMessages({ ...idle, paused: true }).map((item) => item.taskId),
    ['a'],
  );
});

void test('unconfirmed sends queue only when work is ahead of them', () => {
  const pending: PendingMessage = {
    id: 'pending:1',
    clientRequestId: '1',
    kind: 'user',
    content: 'later',
    time: 40,
  };
  const working = bot([chat('ask-a', 'user', 10, 'a')], [task('a', 'running', { startedAt: 11 })]);
  assert.deepEqual(
    queuedMessages(working, [pending]).map((item) => [item.chat.id, item.taskId]),
    [['pending:1', undefined]],
  );
  assert.ok(
    !conversationMessages(working, [pending]).some((message) => message.id === 'pending:1'),
  );
  const idle = bot([], []);
  assert.deepEqual(queuedMessages(idle, [pending]), []);
  assert.deepEqual(
    conversationMessages(idle, [pending]).map((message) => message.id),
    ['pending:1'],
  );
});

void test('a queued prompt moves after the reply it waited for once its own turn starts', () => {
  const chats = [
    chat('ask-a', 'user', 10, 'a'),
    chat('ask-b', 'user', 20, 'b'),
    chat('file-a', 'artifact', 25, 'a'),
    chat('reply-a', 'assistant', 30, 'a'),
    chat('reply-b', 'assistant', 50, 'b'),
  ];
  const tasks = [
    task('a', 'completed', { startedAt: 11 }),
    task('b', 'completed', { startedAt: 31 }),
  ];
  assert.deepEqual(
    orderQueuedPrompts(chats, tasks).map((message) => message.id),
    ['ask-a', 'file-a', 'reply-a', 'ask-b', 'reply-b'],
  );
  // Prompts that never waited keep their stored position.
  assert.deepEqual(orderQueuedPrompts(chats.slice(0, 1), tasks.slice(0, 1)), chats.slice(0, 1));
});

void test('send now runs before earlier queued messages, otherwise order is preserved', () => {
  const ordered = queuedTasks([
    task('done', 'completed'),
    task('b', 'queued'),
    task('c', 'queued', { sendNowAt: 5 }),
    task('d', 'queued'),
  ]);
  assert.deepEqual(
    ordered.map((item) => item.id),
    ['c', 'b', 'd'],
  );
});

void test('send now stops current work and dispatches the chosen queued message next', async (t) => {
  const store = await testStore(t);
  const dispatched: string[] = [];
  const paused: string[] = [];
  const guard = new RuntimeGuard({
    atomic: (fn) => store.transaction(fn),
    assertExecution: () => {},
    assertMembership: async () => {},
  });
  const runtime = new TaskRuntime({
    store,
    guard,
    config: { agentConfigured: true },
    isClosing: () => false,
    assertMembership: async () => {},
    authorizeRoutine: async () => {},
    dispatch: async (_name, id) => {
      dispatched.push(String(id));
      return 'fixture-run';
    },
    resultFailure: async () => undefined,
    workspaces: {
      busy: () => false,
      authorize: async () => {},
      canReplay: () => true,
      current: () => true,
      pause: (botId) => {
        paused.push(botId);
      },
      complete: async () => {},
      acknowledgementFailure: async () => undefined,
    },
  });
  const first = await runtime.submit('scout', 'Long task');
  await runtime.pump('scout');
  const second = await runtime.submit('scout', 'Then this');
  const third = await runtime.submit('scout', 'Actually, this first');
  await runtime.pump('scout');
  assert.deepEqual(dispatched, [first.id]);
  assert.equal((await store.task(second.id)).status, 'queued');

  await runtime.sendNow(third.id);
  assert.deepEqual(paused, ['scout']);
  assert.equal((await store.task(first.id)).status, 'interrupted');
  assert.equal((await store.bot('scout')).paused, false);
  await runtime.pump('scout');
  assert.deepEqual(dispatched, [first.id, third.id]);
  assert.equal((await store.task(second.id)).status, 'queued');

  // A replay for a message that already started acknowledges it without stopping anything.
  await runtime.sendNow(third.id);
  assert.deepEqual(paused, ['scout']);
  assert.equal((await store.task(third.id)).status, 'dispatching');
  await assert.rejects(runtime.sendNow(first.id), /no longer waiting/);
});

void test('the stop button targets the same prioritized prompt the transcript shows as starting', () => {
  const waiting = bot(
    [chat('ask-first', 'user', 10, 'first'), chat('ask-now', 'user', 20, 'now')],
    [task('first', 'queued'), task('now', 'queued', { sendNowAt: 30 })],
  );
  assert.equal(conversationMessages(waiting)[0].taskId, 'now');
  assert.equal(activeTask(waiting)?.id, 'now');
  assert.deepEqual(
    queuedMessages(waiting).map((item) => item.taskId),
    ['first'],
  );
});
