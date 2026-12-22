import {installProxyFixture} from './helpers/proxy-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOT_TEMPLATES,
  ONBOARDING_TEMPLATE,
  ONBOARDING_WELCOME_MESSAGE,
} from '../shared/contracts/bot-templates.ts';
import { normalizeBotProfile } from '../shared/contracts/bot-profile.ts';
import { BOT_DEFAULTS, Store } from '../src/store.ts';
import { insertOnboardingWelcome } from '../src/storage/starter-welcome.ts';
import { initializeTenantStarterBots } from '../src/storage/starter-bots.ts';
import { NoteService } from '../src/notes/service.ts';
import { testStore, testTenancy } from './helpers/model-database.ts';

test('starter profiles fit creation limits and new templates grant no optional tools or compute', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  assert.deepEqual(
    BOT_TEMPLATES.map((template) => template.id),
    ['personal', 'onboarding', 'bot-builder', 'public-comms', 'vp-product'],
  );
  assert.equal(new Set(BOT_TEMPLATES.map((template) => template.id)).size, BOT_TEMPLATES.length);
  assert.equal(BOT_TEMPLATES.find((template) => template.id === 'vp-product')?.audience, 'company');
  for (const template of BOT_TEMPLATES) {
    const profile = normalizeBotProfile(template.profile);
    assert.deepEqual(profile.enabledTools, []);
    const bot = await store.createBot(profile, `template-${template.id}`);
    assert.equal(bot.instructions, template.profile.instructions);
    assert.equal(bot.multiplayerExecution, undefined);
    assert.deepEqual(bot.enabledTools, []);
  }
  assert.deepEqual(await store.tasks(), []);
  assert.deepEqual(await store.desktops(), []);
  assert.deepEqual(
    (await store.bots()).slice(0, BOT_DEFAULTS.length).map((bot) => bot.name),
    ['Onboarding', 'Personal', 'Bot builder', 'Public Comms'],
  );
  assert.equal(
    (await store.bot('onboarding')).instructions,
    ONBOARDING_TEMPLATE.profile.instructions,
  );
});

test('trusted Okta starter initialization is concurrent-safe and never resurrects removed starters', async (t) => {
  const f = await testTenancy(t, { legacyStarters: false });
  await installProxyFixture(f.admin,f.schema,f.role);
  const identity = {
    issuer: 'https://proxy-issuer.example',
    subject: 'starter-user',
    displayName: 'Starter user',
  };
  const scopes = await Promise.all(
    Array.from({ length: 4 }, () => f.tenancy.onboardOktaIdentity(identity)),
  );
  assert.ok(scopes.every((scope) => scope.workspaceId === scopes[0].workspaceId));
  const scope = scopes[0],
    store = f.tenancy.scopedStore(scope.workspaceId);
  const bots = await store.bots();
  assert.deepEqual(
    bots.map((bot) => bot.name),
    BOT_DEFAULTS.map((bot) => bot.name),
  );
  assert.ok(bots.every((bot) => !BOT_DEFAULTS.some((template) => template.id === bot.id)));
  assert.deepEqual(await store.tasks(), []);
  assert.deepEqual(await store.desktops(), []);
  assert.equal((await store.query('SELECT bot_id FROM multiplayer_publications')).length, 0);
  const onboarding = bots.find((bot) => bot.name === 'Onboarding');
  assert.ok(onboarding);
  assert.deepEqual(onboarding.enabledTools, []);
  assert.deepEqual(
    (await store.chats(onboarding.id)).map((message) => message.content),
    [ONBOARDING_WELCOME_MESSAGE],
  );
  await f.tenancy.onboardOktaIdentity(identity);
  assert.equal((await store.chats(onboarding.id)).length, 1);
  await store.query('DELETE FROM chats WHERE bot_id=$1', [onboarding.id]);
  await store.query('DELETE FROM bots WHERE id=$1', [onboarding.id]);
  await f.tenancy.onboardOktaIdentity(identity);
  assert.deepEqual(
    (await store.bots()).map((bot) => bot.id),
    bots.filter((bot) => bot.id !== onboarding.id).map((bot) => bot.id),
  );
  await store.query('DELETE FROM bots');
  await f.tenancy.onboardOktaIdentity(identity);
  assert.deepEqual(await store.bots(), []);
  await assert.rejects(
    initializeTenantStarterBots(store, {
      ...scope,
      authorizationVersion: scope.authorizationVersion + 1,
    }),
    /denied/,
  );
});

test('initializer preserves existing and tombstoned workspaces and onboarding notes stay personal', async (t) => {
  const f = await testTenancy(t, { legacyStarters: false });
  await installProxyFixture(f.admin,f.schema,f.role);
  const onboarding = (await f.A.bots()).find((bot) => bot.name === 'Onboarding');
  assert.ok(onboarding);
  await f.A.updateBotProfile(onboarding.id, {
    name: 'My learning guide',
    instructions: 'Keep my chosen instructions',
  });
  const before = await f.A.bots();
  await f.A.query("DELETE FROM migrations WHERE id='initial-bots-v1'");
  await initializeTenantStarterBots(f.A, f.a);
  assert.deepEqual(await f.A.bots(), before);
  const notes = new NoteService(f.A, { authorization: f.a });
  await notes.operate(
    onboarding.id,
    'create',
    {
      title: 'Onboarding progress',
      content:
        'chat: complete; user confirmed a useful answer. personal-bot: exploring; next: try the chosen bot with a real prompt.',
    },
    { requestId: 'progress-request' },
  );
  // A new service instance reads the same durable record, without another user seeing it.
  const persisted = await new NoteService(f.A, { authorization: f.a }).list(onboarding.id);
  assert.equal(persisted.notes.length, 1);
  assert.match(persisted.notes[0].content, /personal-bot: exploring/);
  await assert.rejects(
    new NoteService(f.B, { authorization: f.b }).list(onboarding.id),
    /not found/,
  );
  const tombstone = (await f.B.bots())[0];
  await f.B.query('DELETE FROM chats');
  await f.B.query('DELETE FROM bots');
  await f.B.query("DELETE FROM migrations WHERE id='initial-bots-v1'");
  await f.B.query('INSERT INTO bots(id,json) VALUES($1,$2)', [
    tombstone.id,
    { ...tombstone, deletedAt: Date.now() },
  ]);
  await initializeTenantStarterBots(f.B, f.b);
  assert.deepEqual(await f.B.bots(), []);
  assert.equal((await f.B.query('SELECT id FROM bots')).length, 1);
});

test('Onboarding has one saved welcome on initial seeding and explicit renamed template creation, without notifications or compute', async (t) => {
  const store = await testStore(t, { legacyStarters: false });
  assert.deepEqual(
    (await store.chats('onboarding')).map((message) => ({
      kind: message.kind,
      content: message.content,
    })),
    [{ kind: 'assistant', content: ONBOARDING_WELCOME_MESSAGE }],
  );
  for (const bot of (await store.bots()).filter((bot) => bot.id !== 'onboarding'))
    assert.deepEqual(await store.chats(bot.id), []);
  const input = {
    ...ONBOARDING_TEMPLATE.profile,
    name: 'My learning companion',
    templateId: 'onboarding',
  };
  const [created, retry] = await Promise.all([
    store.createBot(input, 'welcome-create'),
    store.createBot(input, 'welcome-create'),
  ]);
  assert.equal(created.id, retry.id);
  assert.deepEqual(
    (await store.chats(created.id))
      .filter((message) => message.kind === 'assistant')
      .map((message) => message.content),
    [ONBOARDING_WELCOME_MESSAGE],
  );
  await store.transaction(() => insertOnboardingWelcome(store, created.id));
  assert.equal(
    (await store.chats(created.id)).filter((message) => message.kind === 'assistant').length,
    1,
  );
  await assert.rejects(
    store.createBot({ ...input, templateId: 'personal' }, 'welcome-create'),
    /different bot profile/,
  );
  await assert.rejects(
    store.createBot({ ...input, templateId: undefined }, 'welcome-create'),
    /different bot profile/,
  );
  for (const templateId of ['unknown', '', null, 42])
    await assert.rejects(
      store.createBot({ ...input, templateId }, `invalid-template-${String(templateId)}`),
      /available bot template/,
    );
  const plain = await store.createBot({ name: 'Onboarding', instructions: '' }, 'plain-name');
  assert.equal(
    (await store.chats(plain.id)).filter((message) => message.kind === 'assistant').length,
    0,
  );
  await store.chat(plain.id, 'user', 'I already started');
  await store.transaction(() => insertOnboardingWelcome(store, plain.id));
  assert.equal(
    (await store.chats(plain.id)).filter((message) => message.kind === 'assistant').length,
    0,
  );
  const personal = await store.createBot(
    { name: 'Personal', instructions: '', templateId: 'personal' },
    'personal-template',
  );
  assert.equal(
    (await store.chats(personal.id)).filter((message) => message.kind === 'assistant').length,
    0,
  );
  assert.deepEqual(await store.tasks(), []);
  assert.deepEqual(await store.desktops(), []);
  assert.equal((await store.query('SELECT id FROM notification_outbox')).length, 0);
  const [{ schema }] = await store.query<{ schema: string }>('SELECT current_schema() AS schema');
  await store.close();
  const reopened = await Store.open(process.env.TEST_DATABASE_URL!, { schema });
  try {
    assert.equal((await reopened.chats('onboarding')).length, 1);
    assert.equal(
      (await reopened.chats(created.id)).filter((message) => message.kind === 'assistant').length,
      1,
    );
  } finally {
    await reopened.close();
  }
});
