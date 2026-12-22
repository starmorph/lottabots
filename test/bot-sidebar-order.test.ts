import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { sameSidebarGroup, sortSidebarBots } from '../shared/contracts/bot-sidebar.ts';
import { randomBytes } from 'node:crypto';
import { migrateTenancy } from '../src/tenancy/schema.ts';
import { TenancyStore } from '../src/tenancy/store.ts';
import { provisionIdentity } from '../src/tenancy/admin.ts';

async function setup(t: TestContext) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_sidebar_order_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  let store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  t.after(async () => {
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return {
    get store() {
      return store;
    },
    async reopen() {
      await store.close();
      store = await Store.open(url, { schema });
    },
  };
}

test('sidebar moves reorder within and between sections, persist after restart and preserve bot state', async (t) => {
  const f = await setup(t);
  const ids = async (section = '', pinned = false) =>
    sortSidebarBots(
      (await f.store.bots()).filter((bot) =>
        sameSidebarGroup(bot.sidebar ?? {}, { section, pinned }),
      ),
    ).map((bot) => bot.id);
  const original = await ids();
  const [first, second, third, ...rest] = original;
  const before = await f.store.bot(third);
  await f.store.updateBotSidebar(third, { section: '', pinned: false, beforeId: first });
  assert.deepEqual(await ids(), [third, first, second, ...rest]);
  await f.store.updateBotSidebar(first, { section: 'Research', pinned: false, beforeId: null });
  await f.store.updateBotSidebar(second, { section: 'Research', pinned: false, beforeId: first });
  assert.deepEqual(await ids('Research'), [second, first]);
  assert.deepEqual(await ids(), [third, ...rest]);
  await f.store.updateBotSidebar(second, { section: '', pinned: false, beforeId: null });
  assert.deepEqual(await ids(), [third, ...rest, second]);
  await f.store.updateBotSidebar(third, { section: '', pinned: true, beforeId: null });
  assert.deepEqual(await ids('', true), [third]);
  await f.reopen();
  assert.deepEqual(await ids(), [...rest, second]);
  assert.deepEqual(await ids('Research'), [first]);
  assert.deepEqual(await ids('', true), [third]);
  const saved = await f.store.bot(third);
  const { sidebar: _savedSidebar, ...savedProfile } = saved;
  const { sidebar: _originalSidebar, ...originalProfile } = before;
  assert.deepEqual(savedProfile, originalProfile);
  // Menu-based moves append rather than carrying an old section's position along.
  await f.store.updateBotSidebar(third, { pinned: false, section: 'Research' });
  assert.deepEqual(await ids('Research'), [first, third]);
});

test('invalid destinations and failed saves roll back the entire sidebar move', async (t) => {
  const { store } = await setup(t);
  const [a, b, c] = await store.bots();
  await store.updateBotSidebar(c.id, { section: 'Elsewhere' });
  const before = await store.bots();
  for (const patch of [
    { beforeId: null },
    { pinned: false, section: '', beforeId: 42 },
    { pinned: false, section: '', beforeId: 'missing' },
    { pinned: false, section: '', beforeId: c.id },
    { pinned: false, section: '', beforeId: a.id },
    { order: -1 },
  ]) {
    await assert.rejects(store.updateBotSidebar(a.id, patch));
    assert.deepEqual(await store.bots(), before);
  }
  const save = store.saveBot.bind(store);
  store.saveBot = async (bot) => {
    if (bot.id === b.id) throw new Error('Save failed');
    return save(bot);
  };
  await assert.rejects(
    store.updateBotSidebar(b.id, { pinned: false, section: '', beforeId: a.id }),
    /Save failed/,
  );
  store.saveBot = save;
  assert.deepEqual(await store.bots(), before);
});

test('sidebar moves cannot use destinations in another workspace', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const suffix = randomBytes(8).toString('hex'),
    schema = `test_sidebar_${suffix}`,
    role = `sidebar_${suffix}`;
  const password = randomBytes(32).toString('hex');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(
    `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`,
  );
  let tenancy: TenancyStore | undefined;
  t.after(async () => {
    await tenancy?.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`DROP ROLE ${role}`);
    await admin.end();
  });
  await migrateTenancy(url, { schema, runtimeRole: role });
  const a = await provisionIdentity(url, {
    schema,
    issuer: 'https://example.test',
    subject: 'alice',
  });
  const b = await provisionIdentity(url, {
    schema,
    issuer: 'https://example.test',
    subject: 'bob',
  });
  const runtimeUrl = new URL(url);
  runtimeUrl.username = role;
  runtimeUrl.password = password;
  tenancy = await TenancyStore.open(runtimeUrl.toString(), { schema });
  const f = { A: tenancy.scopedStore(a.workspaceId), B: tenancy.scopedStore(b.workspaceId) };
  const bot = (await f.A.bots())[0],
    foreign = (await f.B.bots())[0];
  const beforeA = await f.A.bots(),
    beforeB = await f.B.bots();
  await assert.rejects(
    f.A.updateBotSidebar(bot.id, { pinned: false, section: '', beforeId: foreign.id }),
    /Destination bot/,
  );
  assert.deepEqual(await f.A.bots(), beforeA);
  assert.deepEqual(await f.B.bots(), beforeB);
});
