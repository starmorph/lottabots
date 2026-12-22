import { installProxyFixture } from './helpers/proxy-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient } from '@tanstack/react-query';
import { testTenancy } from './helpers/model-database.ts';
import { assignCompanyMembership, revokeCompanyMembership } from '../src/tenancy/companies.ts';
import { PeopleConversations } from '../src/multiplayer/conversations.ts';
import { MultiplayerService } from '../src/multiplayer/service.ts';
import { streamChanges, visibleChanges } from '../src/http/stream-changes.ts';
import { WorkspaceChanges } from '../src/storage/live-changes.ts';
import { parseLiveChanges } from '../shared/contracts/live-changes.ts';
import { mergeConversationPage } from '../web/features/multiplayer/conversation-page.ts';
import { liveQueries, repairInterval } from '../web/lib/live-queries.ts';
import { createSessionScope } from '../web/lib/session-scope.ts';

test('workspace subscriptions publish only committed scoped changes and coalesce bursts', async (t) => {
  const { A, B } = await testTenancy(t);
  const first = streamChanges(A.changes),
    second = streamChanges(B.changes);
  t.after(first.close);
  t.after(second.close);
  const [bot] = await A.bots();
  const save = () => A.query('UPDATE bots SET json=json WHERE id=$1', [bot.id]);
  await assert.rejects(
    A.transaction(async () => {
      await save();
      throw new Error('rollback');
    }),
    /rollback/,
  );
  assert.deepEqual(first.drain(), []);
  await A.transaction(async () => {
    await save();
    await save();
    assert.deepEqual(first.drain(), []);
  });
  assert.deepEqual(first.drain(), ['workspace']);
  assert.deepEqual(second.drain(), []);
});

test('direct updates respect current company and authorization and merge only subsequent messages', async (t) => {
  const f = await testTenancy(t);
  for (const scope of [f.a, f.b])
    await assignCompanyMembership(f.adminUrl, {
      schema: f.schema,
      ...scope,
      companyId: 'acme',
      companyName: 'Acme',
    });
  const service = new PeopleConversations(
    new MultiplayerService(f.tenancy, async () => {
      throw new Error('No execution');
    }),
  );
  const dm = await service.create(f.a, { requestId: 'dm', memberIds: [f.b.userId] });
  const first = await service.message(f.a, dm.id, { requestId: 'one', content: 'first' });
  const base = await service.conversation(f.b, dm.id);
  assert.ok(first.readTargetId);
  const company = async () => (await f.tenancy.companyIdentity(f.b))?.company.id;
  const receiver = streamChanges(f.B.changes);
  t.after(receiver.close);
  await service.typing(f.a, dm.id, { active: true });
  const typing = visibleChanges(receiver.drain(), await company());
  assert.deepEqual(typing, [{ kind: 'typing', id: dm.id, userId: f.a.userId, active: true }]);
  const noChange = await service.conversation(f.b, dm.id, first.readTargetId);
  assert.equal(noChange.messages.length, 0);
  assert.equal(noChange.readTargetId, first.readTargetId);
  await service.message(f.a, dm.id, { requestId: 'two', content: 'second' });
  await service.message(f.a, dm.id, { requestId: 'three', content: 'third' });
  const hints = visibleChanges(receiver.drain(), await company());
  assert.equal(hints.length, 1);
  assert.deepEqual(hints, [
    {
      kind: 'conversation',
      id: dm.id,
      updatedAt: (await service.conversation(f.a, dm.id)).updatedAt,
    },
  ]);
  const delta = await service.conversation(f.b, dm.id, first.readTargetId);
  assert.deepEqual(
    delta.messages.map((m) => m.content),
    ['second', 'third'],
  );
  const merged = mergeConversationPage(delta, dm.id, base);
  assert.deepEqual(
    merged.messages.map((m) => m.content),
    ['first', 'second', 'third'],
  );
  assert.throws(() => mergeConversationPage(delta, dm.id, merged), /cursor/);
  assert.throws(
    () =>
      mergeConversationPage(
        { ...delta, messages: [...base.messages, ...delta.messages] },
        dm.id,
        base,
      ),
    /Invalid/,
  );
  const reset = await service.conversation(f.b, dm.id, 'gone');
  assert.equal(reset.deltaFrom, undefined);
  assert.equal(reset.messages.length, 3);
  await service.typing(f.a, dm.id, { active: true });
  await revokeCompanyMembership(f.adminUrl, { schema: f.schema, ...f.b });
  assert.ok(
    visibleChanges(receiver.drain(), await company()).every((hint) => typeof hint === 'string'),
  );
  await assert.rejects(service.conversation(f.b, dm.id, first.readTargetId));
});

test('slow subscribers have bounded changes and can be stopped while idle', async () => {
  const source = new WorkspaceChanges(),
    stream = streamChanges(source);
  for (let i = 0; i < 200; i++)
    source.publish({ companyId: 'acme', update: { kind: 'conversation', id: String(i) } });
  const batch = parseLiveChanges(visibleChanges(stream.drain(), 'acme'));
  assert.ok(batch.includes('access') && batch.length <= 64);
  assert.throws(() => parseLiveChanges([{ kind: 'conversation', id: '../test' }]));
  assert.throws(() => parseLiveChanges(Array(65).fill('workspace')));
  const controller = new AbortController();
  const pending = stream.wait(10000, controller.signal);
  controller.abort();
  await assert.rejects(pending);
  stream.close();
  source.publish('workspace');
  assert.deepEqual(stream.drain(), []);
});

test('a session restores foreground polling on disconnect and expires transient typing locally', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new QueryClient();
  const scope = createSessionScope(
    { user: { id: 'alice', label: 'Alice' }, workspaceId: 'a', authorizationVersion: 1 },
    () => {},
  );
  const live = liveQueries(scope, client);
  const key = ['multiplayer', 'conversations', 'dm'];
  const bob = { id: 'bob', label: 'Bob' };
  client.setQueryData(key, { id: 'dm', members: [bob] });
  const active = () => client.getQueryData<{ typing?: unknown[] }>(key)?.typing;
  live.connect();
  const interval = repairInterval(scope, 1500);
  assert.ok(interval >= 25000 && interval <= 30000);
  live.connect();
  assert.equal(repairInterval(scope, 1500), interval);
  live.apply([{ kind: 'typing', id: 'dm', userId: 'bob', active: true }]);
  assert.deepEqual(active(), [bob]);
  t.mock.timers.tick(6001);
  assert.deepEqual(active(), []);
  live.disconnect();
  assert.equal(repairInterval(scope, 1500), 1500);
  scope.dispose();
  assert.throws(() => live.apply(['workspace']));
  live.close();
  client.clear();
});

test('stream resolution drops revoked company membership without caching it on the identity', async (t) => {
  const f = await testTenancy(t);
  await installProxyFixture(f.admin, f.schema, f.role);
  const claims = { issuer: 'https://proxy-issuer.example', subject: 'stream-test' };
  const scope = await f.tenancy.onboardOktaIdentity(claims);
  await assignCompanyMembership(f.adminUrl, {
    schema: f.schema,
    ...scope,
    companyId: 'test',
    companyName: 'Test',
  });
  assert.deepEqual(await f.tenancy.resolveActiveSession(claims, true), {
    ...scope,
    companyId: 'test',
  });
  assert.deepEqual(await f.tenancy.resolveActiveSession(claims, false), scope);
  await revokeCompanyMembership(f.adminUrl, { schema: f.schema, ...scope });
  assert.deepEqual(await f.tenancy.resolveActiveSession(claims, true), {
    ...scope,
    companyId: undefined,
  });
});

test('conversation-only commits signal participants without waking unrelated jobs', async (t) => {
  const f = await testTenancy(t);
  for (const scope of [f.a, f.b])
    await assignCompanyMembership(f.adminUrl, {
      schema: f.schema,
      ...scope,
      companyId: 'acme',
      companyName: 'Acme',
    });
  const service = new PeopleConversations(
    new MultiplayerService(f.tenancy, async () => {
      throw new Error('No execution');
    }),
  );
  const wakes: string[] = [];
  t.after(
    f.tenancy.observeActivity((id) => {
      if (id) wakes.push(id);
    }),
  );
  const inbox = streamChanges(f.B.changes);
  t.after(inbox.close);
  const dm = await service.create(f.a, { requestId: 'dm', memberIds: [f.b.userId] });
  await service.typing(f.a, dm.id, { active: true });
  const sent = await service.message(f.a, dm.id, { requestId: 'message', content: 'hi' });
  await service.read(f.b, dm.id, { readThroughId: sent.readTargetId });
  assert.deepEqual(wakes, []);
  assert.ok(
    visibleChanges(inbox.drain(), 'acme').some(
      (c) => typeof c !== 'string' && c.kind === 'conversation' && c.id === dm.id,
    ),
  );
  const [bot] = await f.A.bots();
  await f.A.transaction(async () => {
    await f.A.createTask(bot.id, 'work', { requestId: 'mixed', authorization: f.a });
    await f.A.query('UPDATE multiplayer_conversations SET json=json WHERE id=$1', [dm.id]);
    assert.deepEqual(wakes, []);
  });
  assert.deepEqual(wakes, [f.a.workspaceId]);
});
