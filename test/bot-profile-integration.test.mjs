import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { testStore } from './database.mjs';
import { Store, BOT_DEFAULTS } from '../src/store.ts';
import { createApp } from '../src/server.ts';
import { buildSystemPrompt } from '../src/agent.ts';
import { LEGACY_BOT_INSTRUCTIONS } from '../src/legacy-bot-profiles.ts';

test('profile create/edit accepts empty instructions, preserves identity and rejects changed duplicate requests', async () => {
  const store = await testStore();
  const bot = await store.createBot({ name: 'Anything', role: 'Ignored specialist' }, 'general-bot');
  assert.equal(bot.instructions, '');
  assert.equal(bot.role, '');
  assert.equal((await store.tasks(bot.id)).length, 0);
  assert.equal((await store.desktops()).length, 0);
  await store.updateBotProfile(bot.id, { name: 'Renamed', instructions: 'Use concise answers.' });
  assert.equal((await store.createBot({ name: 'Anything' }, 'general-bot')).id, bot.id);
  await assert.rejects(store.createBot({ name: 'Different draft' }, 'general-bot'), /different bot profile/);
  const cleared = await store.updateBotProfile(bot.id, { name: 'Renamed', instructions: '' });
  assert.equal(cleared.instructions, '');
  assert.equal(cleared.id, bot.id);
  assert.equal(cleared.creationRequestId, 'general-bot');
  await assert.rejects(store.updateBotProfile(bot.id, { name: '', instructions: 'Replace' }));
  assert.equal((await store.bot(bot.id)).name, 'Renamed');
});

test('legacy migration clears only exact starter instructions, retains originals, and never resurrects removed demo bots', async () => {
  const store = await testStore();
  const [{ schema }] = await store.query('SELECT current_schema() AS schema');
  const original = [...LEGACY_BOT_INSTRUCTIONS][0];
  const scout = await store.bot('scout'), maker = await store.bot('maker');
  delete scout.profileVersion; delete maker.profileVersion;
  await store.saveBot({ ...scout, instructions: original, role: 'Old label' });
  await store.saveBot({ ...maker, instructions: `${original} Also use my preferred sources.` });
  await store.chat('scout', 'user', 'Keep this conversation');
  await store.query("DELETE FROM bots WHERE id='reviewer'");
  await store.close();
  const reopened = await Store.open(process.env.TEST_DATABASE_URL, { schema });
  try {
    const migrated = await reopened.bot('scout');
    assert.equal(migrated.instructions, '');
    assert.equal(migrated.previousDefaultInstructions, original);
    assert.equal(migrated.role, 'Old label'); // Retained as inert compatibility metadata.
    assert.equal((await reopened.bot('maker')).instructions, `${original} Also use my preferred sources.`);
    assert.equal((await reopened.chats('scout'))[0].content, 'Keep this conversation');
    assert.equal((await reopened.bots()).length, BOT_DEFAULTS.length - 1);
    // A user may intentionally choose the same text after the migration.
    await reopened.updateBotProfile('scout', { name: 'Scout', instructions: original });
  } finally { await reopened.close(); }
  const twice = await Store.open(process.env.TEST_DATABASE_URL, { schema });
  try { assert.equal((await twice.bot('scout')).instructions, original); }
  finally { await twice.close(); }
});

test('agent prompt strips legacy role labels from self and teammate metadata', () => {
  const prompt = buildSystemPrompt({ bot: { name: 'Reviewer', role: 'ROLE_SENTINEL', instructions: '' },
    teammates: [{ id: 'custom-id', name: 'Maker', role: 'TEAM_ROLE_SENTINEL', secret: 'EXTRA_SENTINEL' }] });
  assert.match(prompt, /general-purpose assistant/);
  assert.match(prompt, /Optional user instructions: None\./);
  assert.match(prompt, /custom-id/);
  assert.doesNotMatch(prompt, /ROLE_SENTINEL|EXTRA_SENTINEL/);
});

test('HTTP profile create and settings do not require roles or instructions and never dispatch compute', async t => {
  const store = await testStore();
  const config = { port: 0, password: 'test-profile-password', bridgeSecret: 'b'.repeat(40), publicUrl: 'https://example.test', seconds: 600, agentConfigured: true };
  const dispatches = [];
  const app = await createApp(config, { dispatch: async (...args) => { dispatches.push(args); return 'run'; }, terminate: async () => {} }, store);
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  config.port = app.server.address().port;
  t.after(async () => { await app.close(); await store.close(); });
  const base = `http://127.0.0.1:${config.port}`;
  let cookie = '';
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
  const login = await post('/login', { password: config.password });
  cookie = login.headers.get('set-cookie').split(';')[0];
  const response = await post('/api/bots', { name: 'General bot', requestId: 'http-profile' });
  assert.equal(response.status, 201);
  const bot = await response.json();
  assert.equal(bot.instructions, '');
  const updated = await post(`/api/bots/${bot.id}/settings`, { name: 'Anything', instructions: '' });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).instructions, '');
  assert.deepEqual(dispatches, []);
});
