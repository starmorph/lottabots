import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { testTenancy } from './helpers/model-database.ts';
import { assignCompanyMembership } from '../src/tenancy/companies.ts';
import { provisionIdentity } from '../src/tenancy/admin.ts';
import { createApp } from '../src/server.ts';
import { MultiplayerService } from '../src/multiplayer/service.ts';
import { PeopleConversations, botContextPrompt } from '../src/multiplayer/conversations.ts';
import { type ThreadRow } from '../src/multiplayer/threads.ts';
import {
  DEFAULT_MULTIPLAYER_POLICY,
  type MultiplayerPolicy,
} from '../shared/contracts/multiplayer.ts';
import { peopleConversationTitle } from '../shared/contracts/people-conversations.ts';
import type { WorkspaceApp } from '../src/runtime-types.ts';

async function fixture(t: TestContext) {
  const f = await testTenancy(t);
  const c = await provisionIdentity(f.adminUrl, {
    schema: f.schema,
    issuer: 'https://example.test',
    subject: 'charlie',
  });
  const outsider = await provisionIdentity(f.adminUrl, {
    schema: f.schema,
    issuer: 'https://example.test',
    subject: 'outsider',
  });
  for (const scope of [f.a, f.b, c])
    await assignCompanyMembership(f.adminUrl, {
      schema: f.schema,
      ...scope,
      companyId: 'acme',
      companyName: 'Acme',
    });
  await assignCompanyMembership(f.adminUrl, {
    schema: f.schema,
    ...outsider,
    companyId: 'outside',
    companyName: 'Outside Company',
  });
  const apps = new Map<string, WorkspaceApp>();
  const multiplayer = new MultiplayerService(f.tenancy, async (scope) => {
    const existing = apps.get(scope.workspaceId);
    if (existing) return existing;
    const app = await createApp(
      {
        port: 0,
        seconds: 600,
        publicUrl: 'https://example.test',
        appUrl: 'https://example.test',
        bridgeSecret: 'b'.repeat(40),
        agentConfigured: true,
        managedReadiness: true,
        tenantScope: scope,
        routinesEnabled: false,
        agentPrewarmEnabled: false,
      },
      {
        dispatch: async () => {
          throw new Error('This test must never dispatch a Workflow');
        },
        terminate: async () => {},
        assertMembership: () => f.tenancy.assertMembership(scope),
        authorizeMultiplayerExecution: (bot, task) =>
          multiplayer.authorizeExecution(scope, bot, task),
      },
      f.tenancy.scopedStore(scope.workspaceId),
    );
    apps.set(scope.workspaceId, app);
    return app;
  });
  const atlas = await f.A.createBot(
    { name: 'Atlas', instructions: 'OWNER PRIVATE INSTRUCTIONS', enabledTools: [] },
    'people-atlas',
  );
  const hidden = await f.A.createBot({ name: 'Hidden', instructions: 'PRIVATE' }, 'people-hidden');
  const publish = async (botId: string, patch: Partial<MultiplayerPolicy> = {}) => {
    const settings = await multiplayer.settings(f.a, botId);
    return multiplayer.policy(f.a, botId, {
      expectedRevision: settings.bot.policyRevision,
      policy: {
        ...DEFAULT_MULTIPLAYER_POLICY,
        visibility: 'company',
        access: 'chat',
        sharedInstructions: 'PUBLIC SHARED INSTRUCTIONS',
        ...patch,
      },
    });
  };
  await publish(atlas.id);
  await multiplayer.ensureOwned(f.a, hidden.id);
  const thread = async (id: string) =>
    (await f.A.query<ThreadRow>('SELECT * FROM multiplayer_threads WHERE id=$1', [id]))[0];
  return {
    ...f,
    c,
    outsider,
    C: f.tenancy.scopedStore(c.workspaceId),
    multiplayer,
    conversations: new PeopleConversations(multiplayer),
    atlas,
    hidden,
    publish,
    thread,
    close: async () => {
      for (const app of apps.values()) await app.close();
    },
  };
}

test('conversation titles name everyone except the viewer unless a title is set', () => {
  const people = [
    { id: 'a', label: 'Ada' },
    { id: 'b', label: 'Bo' },
    { id: 'c', label: 'Cy' },
    { id: 'd', label: 'Di' },
    { id: 'e', label: 'Ed' },
  ];
  assert.equal(peopleConversationTitle(people.slice(0, 2), 'a'), 'Bo');
  assert.equal(peopleConversationTitle(people.slice(0, 4), 'a'), 'Bo, Cy, Di');
  assert.equal(peopleConversationTitle(people, 'a'), 'Bo, Cy and 2 others');
  assert.equal(peopleConversationTitle(people, 'a', '  Launch  '), 'Launch');
});

test('direct conversations are shared by two coworkers and hidden from everyone else', async (t) => {
  const f = await fixture(t);
  try {
    const [first, second] = await Promise.all([
      f.conversations.create(f.a, { requestId: 'dm-a', memberIds: [f.b.userId] }),
      f.conversations.create(f.b, { requestId: 'dm-b', memberIds: [f.a.userId] }),
    ]);
    assert.equal(first.id, second.id, 'one direct conversation per pair');
    assert.equal(first.kind, 'direct');
    const bobLabel = (await f.tenancy.companyMember(f.a, f.b.userId))?.user.label;
    assert.ok(bobLabel);
    assert.equal(first.title, bobLabel);
    await f.conversations.message(f.a, first.id, { requestId: 'hi', content: 'PRIVATE HELLO' });
    await f.conversations.message(f.a, first.id, { requestId: 'hi', content: 'PRIVATE HELLO' });
    await assert.rejects(
      f.conversations.message(f.a, first.id, { requestId: 'hi', content: 'changed' }),
      /already used/,
    );
    const bobList = await f.conversations.list(f.b);
    assert.equal(bobList.conversations.length, 1);
    assert.equal(bobList.conversations[0].unread, true);
    assert.equal(bobList.conversations[0].lastMessage, 'PRIVATE HELLO');
    const bobView = await f.conversations.conversation(f.b, first.id);
    assert.deepEqual(
      bobView.messages.map((message) => [message.kind, message.content]),
      [['person', 'PRIVATE HELLO']],
    );
    assert.equal(bobView.canSend, true);
    await f.conversations.read(f.b, first.id);
    assert.equal((await f.conversations.list(f.b)).conversations[0].unread, false);
    await f.conversations.message(f.b, first.id, { requestId: 'reply', content: 'hey' });
    assert.equal((await f.conversations.conversation(f.a, first.id)).messages.length, 2);

    for (const stranger of [f.c, f.outsider]) {
      await assert.rejects(f.conversations.conversation(stranger, first.id), /not available/);
      await assert.rejects(
        f.conversations.message(stranger, first.id, { requestId: 'x', content: 'let me in' }),
        /not available/,
      );
      await assert.rejects(
        f.conversations.addBot(stranger, first.id, { botId: f.atlas.id }),
        /not available/,
      );
    }
    assert.equal((await f.conversations.list(f.c)).conversations.length, 0);
    assert.doesNotMatch(
      JSON.stringify(await f.C.query('SELECT * FROM multiplayer_conversation_messages')),
      /PRIVATE HELLO/,
      'row security hides messages from non-members',
    );
    await assert.rejects(
      f.conversations.create(f.a, { requestId: 'cross', memberIds: [f.outsider.userId] }),
      /not available/,
    );
    await assert.rejects(
      f.conversations.create(f.a, { requestId: 'none', memberIds: [f.a.userId] }),
      /at least one coworker/,
    );
    const group = await f.conversations.create(f.a, {
      requestId: 'group',
      memberIds: [f.b.userId, f.c.userId],
      title: 'Launch',
    });
    assert.equal(group.kind, 'group');
    assert.equal(group.title, 'Launch');
    assert.notEqual(group.id, first.id);
  } finally {
    await f.close();
  }
});

test('a late read acknowledges only the message visible to the recipient', async (t) => {
  const f = await fixture(t);
  try {
    const dm = await f.conversations.create(f.a, { requestId: 'dm', memberIds: [f.b.userId] });
    const send = (content: string) =>
      f.conversations.message(f.a, dm.id, { requestId: content, content });
    const first = (await send('first')).messages[0];
    const second = (await send('second')).messages[1];
    await f.conversations.read(f.b, dm.id, { readThroughId: first.id });
    assert.equal((await f.conversations.conversation(f.b, dm.id)).unread, true);
    const other = await f.conversations.create(f.a, {
      requestId: 'other',
      memberIds: [f.c.userId],
    });
    const outside = await f.conversations.message(f.a, other.id, {
      requestId: 'outside',
      content: 'other conversation',
    });
    await assert.rejects(
      f.conversations.read(f.b, dm.id, { readThroughId: outside.messages[0].id }),
      /no longer available/,
    );
    const current = await f.conversations.conversation(f.b, dm.id);
    assert.equal(current.readTargetId, second.id);
    assert.equal(current.unread, true);
    await f.conversations.read(f.b, dm.id, { readThroughId: second.id });
    await f.conversations.read(f.b, dm.id, { readThroughId: first.id });
    assert.equal((await f.conversations.conversation(f.b, dm.id)).unread, false);
  } finally {
    await f.close();
  }
});

test('bot prompts carry the conversation since the bot last replied and stay within the limit', () => {
  const alice = { id: 'a', label: 'Alice' },
    bob = { id: 'b', label: 'Bob' };
  assert.equal(botContextPrompt([], 'Bob', '@Atlas hi'), 'Bob: @Atlas hi');
  const prompt = botContextPrompt(
    [
      { kind: 'person', content: 'first  line', author: alice },
      { kind: 'bot', content: 'Ledger says hi', author: null, bot: { id: 'l', name: 'Ledger' } },
      { kind: 'person', content: 'second', author: bob },
    ],
    'Bob',
    '@Atlas sum up',
  );
  assert.equal(
    prompt,
    'Conversation since you last replied:\nAlice: first line\nLedger (bot): Ledger says hi\nBob: second\n\nNow Bob is asking you:\nBob: @Atlas sum up',
  );
  const long = Array.from({ length: 50 }, (_, index) => ({
    kind: 'person' as const,
    content: `message ${index} ${'x'.repeat(300)}`,
    author: alice,
  }));
  const cut = botContextPrompt(long, 'Bob', '@Atlas newest wins', 2000);
  assert.ok(cut.length <= 2000);
  assert.match(cut, /\(earlier messages omitted\)/);
  assert.match(cut, /message 49 /);
  assert.doesNotMatch(cut, /message 0 /);
  assert.match(cut, /Bob: @Atlas newest wins$/);
});

test('bots join only with existing access and read the conversation when mentioned', async (t) => {
  const f = await fixture(t);
  try {
    const dm = await f.conversations.create(f.a, { requestId: 'dm', memberIds: [f.b.userId] });
    const candidates = await f.conversations.candidates(f.a, dm.id);
    const verdict = (id: string) => candidates.bots.find((item) => item.bot.id === id);
    assert.equal(verdict(f.atlas.id)?.eligible, true);
    assert.equal(verdict(f.hidden.id)?.eligible, false);
    assert.match(verdict(f.hidden.id)?.reason ?? '', /private/);
    await assert.rejects(f.conversations.addBot(f.a, dm.id, { botId: f.hidden.id }), /private/);
    await assert.rejects(
      f.conversations.addBot(f.b, dm.id, { botId: f.hidden.id }),
      /not available/,
    );

    // Invited-only bots stay out until every member has been invited.
    await f.publish(f.hidden.id, { visibility: 'invited' });
    await assert.rejects(
      f.conversations.addBot(f.a, dm.id, { botId: f.hidden.id }),
      /Share Hidden with .+ first/,
    );

    await f.conversations.message(f.a, dm.id, { requestId: 'aside', content: 'HUMAN ONLY ASIDE' });
    const joined = await f.conversations.addBot(f.b, dm.id, { botId: f.atlas.id });
    assert.equal(joined.bots[0].status, 'ready');
    assert.equal(joined.bots[0].canAsk, true);
    assert.match(joined.messages.at(-1)?.content ?? '', / added Atlas$/);

    const asked = await f.conversations.message(f.b, dm.id, {
      requestId: 'ask-1',
      content: '@Atlas what changed?',
      botId: f.atlas.id,
    });
    const threadId = asked.bots[0].threadId;
    assert.ok(threadId);
    assert.deepEqual(asked.messages.at(-1)?.to, { id: f.atlas.id, name: 'Atlas' });
    const row = await f.thread(threadId);
    assert.equal(row.requester_user_id, f.b.userId);
    assert.equal(row.status, 'open');
    const prompts = async () =>
      (
        await f.A.query<{ json: { prompt: string } }>(
          'SELECT json FROM multiplayer_messages WHERE thread_id=$1 ORDER BY created_at',
          [threadId],
        )
      ).map((message) => message.json.prompt);
    const [first] = await prompts();
    assert.match(first, /^Conversation since you last replied:\n.+: HUMAN ONLY ASIDE\n/);
    assert.match(first, /Now .+ is asking you:\n.+: @Atlas what changed\?$/);
    assert.doesNotMatch(first, /added Atlas/, 'join events are not context');
    const execution = await f.A.bot(row.execution_bot_id);
    assert.equal(execution.instructions, 'PUBLIC SHARED INSTRUCTIONS');
    assert.doesNotMatch(
      JSON.stringify(await f.conversations.conversation(f.b, dm.id)),
      /Conversation since you last replied/,
      'the composed prompt stays server-side',
    );

    // Alice owns Atlas; Charlie is not in the conversation and sees nothing.
    await assert.rejects(f.multiplayer.thread(f.c, threadId), /not available/);
    const [task] = await f.A.tasks(row.execution_bot_id);
    await f.A.chat(row.execution_bot_id, 'assistant', 'ATLAS REPLY', {
      taskId: task.id,
      streamState: 'complete',
    });
    for (const scope of [f.a, f.b]) {
      const view = await f.conversations.conversation(scope, dm.id);
      const reply = view.messages.find((message) => message.kind === 'bot');
      assert.equal(reply?.content, 'ATLAS REPLY');
      assert.equal(reply?.bot?.id, f.atlas.id);
    }

    await f.A.saveTask({ ...task, status: 'interrupted', finishedAt: Date.now() });
    assert.match(
      (await f.conversations.conversation(f.b, dm.id)).messages.find(
        (message) => message.id === `task:${threadId}:${task.id}`,
      )?.content ?? '',
      /interrupted/i,
    );

    // A second ask from the other person reuses the same thread.
    await f.conversations.message(f.a, dm.id, {
      requestId: 'ask-2',
      content: '@Atlas and next?',
      botId: f.atlas.id,
    });
    assert.equal((await f.conversations.conversation(f.a, dm.id)).bots[0].threadId, threadId);
    const [, second] = await prompts();
    assert.match(second, /^.+: @Atlas and next\?$/, 'only new messages are sent again');
    assert.doesNotMatch(second, /HUMAN ONLY ASIDE|ATLAS REPLY/);
    await assert.rejects(
      f.conversations.message(f.a, dm.id, { requestId: 'x', content: 'hi', botId: f.hidden.id }),
      /Add this bot/,
    );

    // Someone writes to the bot from its own thread instead of the conversation.
    await f.multiplayer.message(f.b, threadId, { requestId: 'direct', prompt: 'DIRECT IN THREAD' });
    const merged = await f.conversations.conversation(f.a, dm.id);
    const direct = merged.messages.filter((message) => message.content === 'DIRECT IN THREAD');
    assert.equal(direct.length, 1);
    assert.equal(direct[0].kind, 'person');
    assert.equal(direct[0].author?.id, f.b.userId);
    assert.deepEqual(direct[0].to, { id: f.atlas.id, name: 'Atlas' });
    assert.equal(
      merged.messages.filter((message) => message.content.includes('@Atlas what changed?')).length,
      1,
      'asks sent from the conversation are not echoed from the thread',
    );
    await f.conversations.message(f.a, dm.id, {
      requestId: 'ask-3',
      content: '@Atlas one more',
      botId: f.atlas.id,
    });
    const third = (await prompts()).at(-1) ?? '';
    assert.match(third, /@Atlas one more$/);
    assert.doesNotMatch(third, /DIRECT IN THREAD/, 'the bot is not re-sent its own thread');
  } finally {
    await f.close();
  }
});

test('request-only bots wait for owner approval before anyone can ask again', async (t) => {
  const f = await fixture(t);
  try {
    await f.publish(f.atlas.id, { access: 'request' });
    const dm = await f.conversations.create(f.b, { requestId: 'dm', memberIds: [f.c.userId] });
    const added = await f.conversations.addBot(f.b, dm.id, { botId: f.atlas.id });
    assert.match(added.bots[0].note, /approves each new request/);
    const asked = await f.conversations.message(f.b, dm.id, {
      requestId: 'ask',
      content: 'Can Atlas help?',
      botId: f.atlas.id,
    });
    assert.equal(asked.bots[0].status, 'pending');
    assert.equal(asked.bots[0].canAsk, false);
    assert.equal((await f.thread(asked.bots[0].threadId ?? '')).status, 'pending');
    const replay = await f.conversations.message(f.b, dm.id, {
      requestId: 'ask',
      content: 'Can Atlas help?',
      botId: f.atlas.id,
    });
    assert.equal(replay.bots[0].threadId, asked.bots[0].threadId);
    assert.equal(
      replay.messages.filter((message) => message.content === 'Can Atlas help?').length,
      1,
    );
    await assert.rejects(
      f.conversations.message(f.c, dm.id, {
        requestId: 'again',
        content: 'Atlas?',
        botId: f.atlas.id,
      }),
      /waiting for its owner/,
    );
    const after = await f.conversations.conversation(f.c, dm.id);
    assert.equal(after.lastMessage, 'Can Atlas help?', 'a refused ask does not leak into previews');
    assert.equal(after.updatedAt, asked.updatedAt);
    assert.equal(
      after.messages.filter((message) => message.content === 'Atlas?').length,
      0,
      'a refused ask leaves no message behind',
    );
  } finally {
    await f.close();
  }
});

test('conversation people carry current photos from the people directory', async (t) => {
  const f = await fixture(t);
  try {
    const lookups: string[][] = [];
    const conversations = new PeopleConversations(f.multiplayer, {
      photoUrls: async (_viewer, ids) => {
        lookups.push([...ids]);
        return new Map(ids.filter((id) => id === f.b.userId).map((id) => [id, `/photo/${id}`]));
      },
    });
    const dm = await conversations.create(f.a, { requestId: 'photo-dm', memberIds: [f.b.userId] });
    await conversations.message(f.b, dm.id, { requestId: 'hello', content: 'hi from bob' });
    const view = await conversations.conversation(f.a, dm.id);
    assert.equal(
      view.members.find((member) => member.id === f.b.userId)?.photoUrl,
      `/photo/${f.b.userId}`,
    );
    assert.equal(view.members.find((member) => member.id === f.a.userId)?.photoUrl, undefined);
    assert.equal(view.messages.at(-1)?.author?.photoUrl, `/photo/${f.b.userId}`);
    const list = await conversations.list(f.a);
    assert.equal(list.conversations[0].lastAuthor?.photoUrl, `/photo/${f.b.userId}`);
    const calls = lookups.length;
    await conversations.list(f.a);
    assert.equal(lookups.length, calls, 'photo lookups are cached between polls');
  } finally {
    await f.close();
  }
});

test('members see each other typing until they send, stop, or the signal lapses', async (t) => {
  const f = await fixture(t);
  try {
    const group = await f.conversations.create(f.a, {
      requestId: 'typing-group',
      memberIds: [f.b.userId, f.c.userId],
      title: 'Launch',
    });
    await f.conversations.typing(f.a, group.id, { active: true });
    const aliceLabel = (await f.tenancy.companyMember(f.b, f.a.userId))?.user.label;
    assert.deepEqual(
      (await f.conversations.conversation(f.b, group.id)).typing?.map((person) => person.label),
      [aliceLabel],
    );
    assert.deepEqual(
      (await f.conversations.list(f.c)).conversations[0].typing?.map((person) => person.id),
      [f.a.userId],
    );
    assert.equal(
      (await f.conversations.conversation(f.a, group.id)).typing,
      undefined,
      'nobody sees themselves typing',
    );

    await f.conversations.message(f.a, group.id, { requestId: 'sent', content: 'ready' });
    assert.equal((await f.conversations.conversation(f.b, group.id)).typing, undefined);

    await f.conversations.typing(f.b, group.id, { active: true });
    await f.conversations.typing(f.b, group.id, { active: false });
    assert.equal((await f.conversations.conversation(f.a, group.id)).typing, undefined);

    await assert.rejects(f.conversations.typing(f.a, group.id, { active: 'yes' }), /true or false/);
    for (const stranger of [f.outsider])
      await assert.rejects(
        f.conversations.typing(stranger, group.id, { active: true }),
        /not available/,
      );
  } finally {
    await f.close();
  }
});

test('a bot loses access to new group context when a member loses bot access', async (t) => {
  const f = await fixture(t);
  try {
    const dm = await f.conversations.create(f.b, { requestId: 'dm', memberIds: [f.c.userId] });
    await f.conversations.addBot(f.b, dm.id, { botId: f.atlas.id });
    await f.multiplayer.revoke(f.a, f.atlas.id, f.c.userId);
    await f.conversations.message(f.c, dm.id, { requestId: 'aside', content: 'Keep in DM' });
    await assert.rejects(
      f.conversations.message(f.b, dm.id, {
        requestId: 'blocked',
        content: 'Summarize for Atlas',
        botId: f.atlas.id,
      }),
      /can’t use/,
    );
    const view = await f.conversations.conversation(f.b, dm.id);
    assert.equal(view.lastMessage, 'Keep in DM');
    assert.equal(view.bots[0].threadId, undefined);
    assert.equal(
      view.messages.some((m) => m.content === 'Summarize for Atlas'),
      false,
    );
    assert.equal((await f.A.query('SELECT id FROM multiplayer_threads')).length, 0);
  } finally {
    await f.close();
  }
});

test('lost follow-up acknowledgements never echo the composed prompt or retarget a closed thread', async (t) => {
  const f = await fixture(t);
  try {
    const dm = await f.conversations.create(f.b, { requestId: 'dm', memberIds: [f.a.userId] });
    await f.conversations.addBot(f.b, dm.id, { botId: f.atlas.id });
    const first = await f.conversations.message(f.b, dm.id, {
      requestId: 'first',
      content: 'Hello',
      botId: f.atlas.id,
    });
    const threadId = first.bots[0].threadId;
    assert.ok(threadId);
    await f.conversations.message(f.a, dm.id, {
      requestId: 'aside',
      content: 'Context for follow-up',
    });
    const send = () =>
      f.conversations.message(f.b, dm.id, {
        requestId: 'second',
        content: 'What changed?',
        botId: f.atlas.id,
      });
    const original = f.multiplayer.message.bind(f.multiplayer);
    f.multiplayer.message = async (...args) => {
      await original(...args);
      throw new Error('Acknowledgement lost');
    };
    await assert.rejects(send(), /Acknowledgement lost/);
    f.multiplayer.message = original;
    const pending = await f.conversations.conversation(f.a, dm.id);
    assert.doesNotMatch(JSON.stringify(pending), /Conversation since you last replied/);
    await f.multiplayer.cancel(f.b, threadId, { requestId: 'cancel' });
    const confirmed = await send();
    assert.equal(confirmed.bots[0].threadId, threadId);
    assert.equal(confirmed.messages.filter((m) => m.content === 'What changed?').length, 1);
    assert.equal((await f.A.query('SELECT id FROM multiplayer_threads')).length, 1);
  } finally {
    await f.close();
  }
});

test('a late bot message is unread even if another member read a newer human message during delivery', async (t) => {
  const f = await fixture(t);
  try {
    const dm = await f.conversations.create(f.b, { requestId: 'dm', memberIds: [f.a.userId] });
    await f.conversations.addBot(f.b, dm.id, { botId: f.atlas.id });
    const original = f.multiplayer.createThread.bind(f.multiplayer);
    f.multiplayer.createThread = async (...args) => {
      const intervening = await f.conversations.message(f.a, dm.id, {
        requestId: 'human',
        content: 'One more detail',
      });
      await f.conversations.read(f.a, dm.id, { readThroughId: intervening.readTargetId });
      return original(...args);
    };
    await f.conversations.message(f.b, dm.id, {
      requestId: 'ask',
      content: 'Help',
      botId: f.atlas.id,
    });
    const view = await f.conversations.conversation(f.a, dm.id);
    assert.equal(view.unread, true);
    assert.equal(view.lastMessage, 'Help');
    assert.equal(view.messages.at(-1)?.content, 'Help');
  } finally {
    await f.close();
  }
});

test('removing and adding the same bot cannot revive an earlier unconfirmed ask', async (t) => {
  const f = await fixture(t);
  try {
    const dm = await f.conversations.create(f.b, { requestId: 'dm', memberIds: [f.a.userId] });
    await f.conversations.addBot(f.b, dm.id, { botId: f.atlas.id });
    const original = f.multiplayer.createThread.bind(f.multiplayer);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.multiplayer.createThread = async (...args) => {
      started.resolve();
      await release.promise;
      await original(...args);
      throw new Error('Acknowledgement lost');
    };
    const ask = () =>
      f.conversations.message(f.b, dm.id, { requestId: 'ask', content: 'Help', botId: f.atlas.id });
    const pending = assert.rejects(ask(), /Acknowledgement lost/);
    await started.promise;
    const removal = f.conversations.removeBot(f.b, dm.id, f.atlas.id);
    release.resolve();
    await pending;
    assert.equal((await removal).bots.length, 0);
    f.multiplayer.createThread = original;
    await f.conversations.addBot(f.b, dm.id, { botId: f.atlas.id });
    const reopened = new PeopleConversations(f.multiplayer);
    await assert.rejects(
      reopened.message(f.b, dm.id, { requestId: 'ask', content: 'Help', botId: f.atlas.id }),
      /original bot conversation changed/,
    );
    assert.equal((await reopened.conversation(f.b, dm.id)).bots[0].threadId, undefined);
    assert.equal((await f.A.query('SELECT id FROM multiplayer_threads')).length, 1);
  } finally {
    await f.close();
  }
});
