import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBotProgress, type BotProgress } from '../shared/contracts/bot-progress.ts';
import type { Workspace } from '../shared/contracts/workspace.ts';
import { mergeBotProgress } from '../web/lib/bot-progress.ts';
import { retainBotProgress } from '../web/lib/bot-progress-stream.ts';
import { actionableReply, conversationMessages } from '../web/lib/conversation-messages.ts';

function fixture(): Workspace {
  return {
    agentConfigured: true,
    artifacts: [],
    bots: [
      {
        id: 'bot',
        name: 'Scout',
        instructions: '',
        color: 'purple',
        paused: false,
        toolPolicyRevision: 1,
        enabledTools: [],
        desktop: null,
        chats: [],
        events: [],
        tasks: [
          {
            id: 'task',
            prompt: 'Explain',
            status: 'running',
            createdAt: 1,
            artifactIds: [],
            parentId: null,
            partialReply: {
              id: 'reply-task-0',
              text: 'Hello',
              updatedAt: 10,
              turn: 0,
              state: 'streaming',
              modelAttempt: 0,
            },
          },
        ],
      },
    ],
  };
}
function progress(): BotProgress {
  return parseBotProgress({
    version: 1,
    botId: 'bot',
    tasks: [
      {
        id: 'task',
        status: 'running',
        resumeCount: 0,
        partialReply: {
          id: 'reply-task-0',
          text: 'Hello world',
          updatedAt: 20,
          turn: 0,
          state: 'streaming',
          modelAttempt: 0,
        },
      },
    ],
  });
}

test('push progress displays immediately and stale workspace polling cannot rewind it', () => {
  const canonical = fixture(),
    update = progress();
  for (let i = 0; i < 3; i++) {
    const merged = mergeBotProgress(canonical, update);
    assert.ok(merged);
    assert.equal(conversationMessages(merged.bots[0])[0].content, 'Hello world');
  }
  assert.equal(canonical.bots[0].tasks[0].partialReply?.text, 'Hello');
  assert.equal(mergeBotProgress(canonical, { ...update, botId: 'other' }), canonical);
  assert.equal(
    mergeBotProgress(canonical, { ...update, tasks: [{ ...update.tasks[0], id: 'unknown' }] }),
    canonical,
  );
});

test('terminal progress remains visible until canonical saved chat arrives without duplicate messages', () => {
  const canonical = fixture(),
    update = progress();
  update.tasks[0].status = 'completed';
  update.tasks[0].partialReply!.state = 'complete';
  const merged = mergeBotProgress(canonical, update);
  assert.ok(merged);
  assert.equal(conversationMessages(merged.bots[0])[0].content, 'Hello world');
  canonical.bots[0].tasks[0].status = 'completed';
  canonical.bots[0].chats.push({
    id: 'reply-task-0',
    taskId: 'task',
    kind: 'assistant',
    content: 'Hello world',
    time: 30,
  });
  const final = mergeBotProgress(canonical, update);
  assert.equal(final, canonical);
  assert.equal(conversationMessages(final.bots[0]).length, 1);
});

test('turn advancement retains full previous commentary until saved chat arrives', () => {
  const canonical = fixture();
  const first = progress();
  first.tasks[0].partialReply!.state = 'complete';
  const next = progress();
  next.tasks[0].partialReply = {
    ...next.tasks[0].partialReply!,
    id: 'reply-task-1',
    turn: 1,
    text: '',
    updatedAt: 30,
  };
  let visible = retainBotProgress(first, next);
  for (const text of ['', 'Next', 'Next answer']) {
    next.tasks[0].partialReply = { ...next.tasks[0].partialReply!, text };
    visible = retainBotProgress(visible, next);
    const merged = mergeBotProgress(canonical, visible)!;
    assert.deepEqual(
      conversationMessages(merged.bots[0]).map((chat) => chat.content),
      ['Hello world'],
    );
    assert.equal(merged.bots[0].chats.length, 0);
    assert.equal(actionableReply(merged.bots[0].chats, 'reply-task-0'), undefined);
    assert.equal(visible.tasks[0].partialReply?.text, text);
  }
  canonical.bots[0].chats.push({
    id: 'reply-task-0',
    taskId: 'task',
    kind: 'assistant',
    content: 'Hello world',
    time: 25,
  });
  const merged = mergeBotProgress(canonical, visible)!;
  assert.deepEqual(
    conversationMessages(merged.bots[0]).map((chat) => chat.content),
    ['Hello world', 'Next answer'],
  );
  assert.equal(
    retainBotProgress(visible, {
      ...next,
      tasks: [{ ...next.tasks[0], resumeCount: 1 }],
    }).tasks[0].priorPartial,
    undefined,
  );
});

test('pause, resumed executions, old turns and old model attempts fence streamed text', () => {
  const canonical = fixture(),
    update = progress();
  canonical.bots[0].paused = true;
  assert.equal(mergeBotProgress(canonical, update), canonical);
  canonical.bots[0].paused = false;
  update.tasks[0].resumeCount = 1;
  assert.equal(mergeBotProgress(canonical, update), canonical);
  update.tasks[0].resumeCount = 0;
  canonical.bots[0].tasks[0].partialReply!.turn = 1;
  assert.equal(mergeBotProgress(canonical, update), canonical);
  canonical.bots[0].tasks[0].partialReply!.turn = 0;
  canonical.bots[0].tasks[0].partialReply!.modelAttempt = 1;
  assert.equal(mergeBotProgress(canonical, update), canonical);
  update.tasks[0].partialReply!.modelAttempt = 2;
  update.tasks[0].partialReply!.text = 'Retried';
  assert.equal(mergeBotProgress(canonical, update)?.bots[0].tasks[0].partialReply?.text, 'Retried');
});

test('progress boundary rejects malformed, oversized and cross-task partial replies', () => {
  const valid = progress();
  for (const invalid of [
    null,
    { ...valid, version: 2 },
    { ...valid, tasks: Array(21).fill(valid.tasks[0]) },
    { ...valid, tasks: [valid.tasks[0], valid.tasks[0]] },
    { ...valid, tasks: [{ ...valid.tasks[0], status: 'invented' }] },
    { ...valid, tasks: [{ ...valid.tasks[0], resumeCount: -1 }] },
    ...[
      { id: 'reply-other-0' },
      { text: 'x'.repeat(40001) },
      { modelAttempt: 3 },
      { turn: 40 },
      { updatedAt: NaN },
    ].map((change) => ({
      ...valid,
      tasks: [{ ...valid.tasks[0], partialReply: { ...valid.tasks[0].partialReply, ...change } }],
    })),
  ])
    assert.throws(() => parseBotProgress(invalid), /Invalid bot progress/);
});
