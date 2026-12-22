import test from 'node:test';
import assert from 'node:assert/strict';
import { testStore, testTenancy } from './helpers/model-database.ts';

test('workspace history limits each bot independently and preserves ordered events and skill metadata', async (t) => {
  const store = await testStore(t);
  await store.query(`INSERT INTO chats(bot_id,id,json)
     SELECT 'scout', 'row-'||n, jsonb_build_object('id','row-'||n,'kind','assistant','time',n,'content',n::text)
     FROM generate_series(1,502) n ORDER BY n`);
  await store.chat('maker', 'user', 'other history');
  await store.event('maker', 'system', 'first');
  await store.event('scout', 'system', 'separate');
  await store.event('maker', 'system', 'last');
  const files = {
    'SKILL.md': Buffer.from('---\nname: example\ndescription: Legacy description\n---\n').toString(
      'base64',
    ),
    'large.txt': 'dW51c2Vk',
  };
  for (const name of ['old', 'new']) {
    await store.query('INSERT INTO bot_skills(bot_id,name,json) VALUES ($1,$2,$3)', [
      'scout',
      name,
      {
        name,
        sha256: 'example',
        files,
        ...(name === 'new' ? { description: 'Current description' } : {}),
      },
    ]);
  }
  const history = await store.workspaceHistory();
  assert.deepEqual(
    history.map((h) => h.bot.id),
    (await store.bots()).map((bot) => bot.id),
  );
  for (const { bot, chats, events, skills } of history) {
    assert.deepEqual(chats, await store.chats(bot.id));
    assert.deepEqual(events, await store.events(bot.id));
    assert.deepEqual(skills, await store.skills(bot.id));
  }
  assert.equal(history.find((h) => h.bot.id === 'scout')?.chats[0].id, 'row-3');
  const maker = await store.bot('maker');
  await store.saveBot({ ...maker, deletingAt: Date.now() });
  const deleting = (await store.workspaceHistory()).find((h) => h.bot.id === 'maker');
  assert.ok(deleting);
  assert.deepEqual([deleting.chats, deleting.events, deleting.skills], [[], [], []]);
});

test('workspace history stays scoped to the current tenant', async (t) => {
  const { A, B } = await testTenancy(t);
  const a = (await A.bots())[0],
    b = (await B.bots())[0];
  await A.chat(a.id, 'user', 'only A');
  await B.chat(b.id, 'user', 'only B');
  assert.deepEqual(
    (await A.workspaceHistory()).flatMap((row) => row.chats.map((chat) => chat.content)),
    ['only A'],
  );
  assert.deepEqual(
    (await B.workspaceHistory()).flatMap((row) => row.chats.map((chat) => chat.content)),
    ['only B'],
  );
});
