import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import {
  REPLY_BREAK,
  splitReplyParts,
  joinedReplyText,
  replyPartId,
} from '../shared/contracts/reply-parts.ts';

async function fixture(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_reply_parts_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const lab = await Lab.open(
    store,
    {
      modelProvider: 'openai',
      model: 'fixture',
      port: 0,
      bridgeSecret: 'fixture',
      agentConfigured: true,
      publicUrl: 'https://example.test',
      seconds: 900,
    },
    { dispatch: async () => 'workflow', terminate: async () => {} },
  );
  t.after(async () => {
    try {
      await lab.close();
    } finally {
      await store.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
  const task = await lab.submit('scout', 'Explain the repository');
  await lab.pump('scout');
  const pending = await store.task(task.id);
  assert.ok(pending.attemptId);
  const identity = { attemptId: pending.attemptId, executionId: 'fixture-worker' };
  await lab.claimRun(task.id, {
    ...identity,
    modelConfiguration: { provider: 'openai', model: 'fixture', protocolVersion: 1 },
  });
  const send = (text: string, state = 'streaming', turn = 0) =>
    lab.taskEvent(task.id, { ...identity, kind: 'reply', text, metadata: { turn, state } });
  const replies = async () =>
    (await store.chats('scout')).filter(
      (chat) => chat.taskId === task.id && chat.kind === 'assistant',
    );
  return { store, lab, task, identity, send, replies };
}
const report = `## Overview\n\nA website and CMS.\n\n${REPLY_BREAK}\n\n## Stack\n\n| Layer | Choice |\n| --- | --- |\n| Runtime | Node |\n\n${REPLY_BREAK}\n\n## Development\n\n\`\`\`sh\nnpm run check\n\`\`\``;

void test('streaming stays raw and finalization persists separate stable reply messages with clean task result', async (t) => {
  const f = await fixture(t);
  await f.send(report);
  const partial = (await f.store.task(f.task.id)).partialReply;
  assert.equal(partial?.text, report);
  assert.deepEqual(await f.replies(), []);
  await f.send(report, 'complete');
  // Finish may carry joined text; the confirmed raw presentation must survive.
  await f.lab.finishRun(f.task.id, { ...f.identity, text: joinedReplyText(report) });
  const messages = await f.replies();
  assert.deepEqual(
    messages.map((message) => message.content),
    splitReplyParts(report),
  );
  assert.deepEqual(
    messages.map((message) => message.id),
    [0, 1, 2].map((index) => replyPartId(`reply-${f.task.id}-0`, index)),
  );
  assert.ok(messages.every((message) => message.streamState === 'complete'));
  const finished = await f.store.task(f.task.id);
  assert.equal(finished.partialReply?.text, report);
  assert.equal(finished.result, joinedReplyText(report));
  await f.store.finishTask(f.task.id, 'completed', report);
  assert.deepEqual(await f.replies(), messages);
  const selected = messages[1];
  await f.store.setReaction('scout', selected.id, '👍', true);
  const followup = await f.store.createTask('scout', 'Explain this stack', {
    replyToId: selected.id,
  });
  assert.equal(followup.replyTo?.id, selected.id);
  assert.equal(followup.replyTo?.content, selected.content);
  assert.deepEqual((await f.store.chatMessage('scout', selected.id)).reactions, ['👍']);
});

void test('commentary groups and later answer remain distinct and committed duplicates preserve reactions', async (t) => {
  const f = await fixture(t);
  await f.send(report, 'commentary');
  const first = await f.replies();
  await f.store.setReaction('scout', first[1].id, '❤️', true);
  await f.send(report, 'commentary');
  assert.equal((await f.replies()).length, 3);
  await f.send('Now the conclusion.', 'streaming', 1);
  await f.send('Now the conclusion.', 'complete', 1);
  await f.lab.finishRun(f.task.id, { ...f.identity, text: 'Now the conclusion.' });
  const final = await f.replies();
  assert.equal(final.length, 4);
  assert.deepEqual(
    final.slice(0, 3).map((message) => message.content),
    splitReplyParts(report),
  );
  assert.deepEqual(final[1].reactions, ['❤️']);
  assert.equal(final[1].time, first[1].time);
});

void test('interruption persists every visible semantic part and fences subsequent worker text', async (t) => {
  const f = await fixture(t);
  const raw = report + '\n\n<!-- reply-br';
  await f.send(raw);
  await f.lab.pause('scout');
  const messages = await f.replies();
  assert.deepEqual(
    messages.map((message) => message.content),
    splitReplyParts(report),
  );
  assert.ok(messages.every((message) => message.streamState === 'interrupted'));
  assert.equal((await f.store.task(f.task.id)).partialReply?.text, raw);
  await assert.rejects(f.send(raw + 'late'), /no longer/);
  assert.deepEqual(await f.replies(), messages);
});

void test('recovery finalization reuses interrupted part IDs and preserves reactions and read position', async (t) => {
  const f = await fixture(t);
  await f.send(report);
  await f.store.finishTask(f.task.id, 'interrupted', 'Connection interrupted');
  const messages = await f.replies();
  await f.store.setReaction('scout', messages[1].id, '👍', true);
  const failed = await f.store.task(f.task.id);
  assert.ok(failed.recovery);
  // Model receipt recovery reopens this exact turn after a verified checkpoint.
  await f.store.saveTask({
    ...failed,
    status: 'running',
    recovery: { ...failed.recovery, resumeCount: 1 },
  });
  await f.store.updateReply(await f.store.task(f.task.id), report, { turn: 0, state: 'complete' });
  await f.store.finishTask(f.task.id, 'completed', joinedReplyText(report));
  const resumed = await f.replies();
  assert.equal(resumed.length, 3);
  assert.deepEqual(
    resumed.map((message) => message.id),
    messages.map((message) => message.id),
  );
  assert.deepEqual(
    resumed.map((message) => message.time),
    messages.map((message) => message.time),
  );
  assert.deepEqual(resumed[1].reactions, ['👍']);
  assert.ok(resumed.every((message) => message.streamState === 'complete'));
});

void test('model retries reset partial text and fence late updates from older attempts', async (t) => {
  const f = await fixture(t);
  const send = (text: string, modelAttempt: number, state = 'streaming', turn = 0) =>
    f.lab.taskEvent(f.task.id, {
      ...f.identity,
      kind: 'reply',
      text,
      metadata: { turn, state, modelAttempt },
    });
  await send('The first attempt stopped', 0);
  await assert.rejects(send('Replacement', 1), /empty reset/);
  await send('', 1);
  await send('Replacement', 1);
  await assert.rejects(send('The first attempt stopped late', 0), /attempt is stale/);
  await assert.rejects(send('Replacement late', 0, 'complete'), /attempt is stale/);
  await assert.rejects(f.send('Replacement legacy update'), /attempt is stale/);
  await assert.rejects(send('Rewind', 1), /cannot rewind/);
  await send('', 2);
  await send('Final answer', 2);
  // The guest publishes the journal-confirmed final answer without an attempt.
  await f.send('Final answer', 'commentary');
  assert.equal((await f.store.task(f.task.id)).partialReply?.modelAttempt, 2);
  assert.deepEqual(
    (await f.replies()).map((reply) => reply.content),
    ['Final answer'],
  );
  await assert.rejects(send('', 2), /turn is stale/);
  await send('Next turn', 0, 'streaming', 1);
  assert.equal((await f.store.task(f.task.id)).partialReply?.modelAttempt, 0);
});

void test('attempt metadata is bounded and legacy streams remain compatible until upgraded', async (t) => {
  const f = await fixture(t);
  await f.send('Legacy partial');
  const send = (text: string, modelAttempt: unknown) =>
    f.lab.taskEvent(f.task.id, {
      ...f.identity,
      kind: 'reply',
      text,
      metadata: { turn: 0, state: 'streaming', modelAttempt },
    });
  for (const invalid of [-1, 3, 0.5, '1', null])
    await assert.rejects(send('', invalid), /Invalid reply update/);
  await send('', 1);
  await send('Retried answer', 1);
  await f.send('Retried answer', 'complete');
  assert.equal((await f.store.task(f.task.id)).partialReply?.text, 'Retried answer');
});
