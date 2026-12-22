import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { createApp } from '../src/server.ts';
import { Session } from '../src/session.ts';

test('shutdown retires idle sandboxes without pausing their bots or clearing existing pauses', async (t) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_idle_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const terminated: string[] = [];
  const app = await createApp(
    {
      port: 0,
      seconds: 600,
      publicUrl: 'https://bots.example',
      bridgeSecret: 'b'.repeat(40),
      agentConfigured: true,
    },
    {
      dispatch: async () => {
        throw new Error('No task should be dispatched');
      },
      terminate: async (id) => {
        terminated.push(id);
      },
    },
    store,
  );
  t.after(async () => {
    await app.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  for (const paused of [false, true]) {
    const bot = await store.createBot({ name: paused ? 'Paused' : 'Idle' }, randomUUID());
    await store.saveBot({ ...bot, paused });
    const session = app.lab.wrap(new Session(600));
    Object.assign(session, {
      botId: bot.id,
      status: 'ready',
      mode: 'agent',
      sandboxId: `idle-${paused}`,
      workspaceReady: true,
      workspaceClaimed: true,
    });
    app.lab.sessions.set(session.id, session);
    app.lab.latest.set(bot.id, session.id);
    await store.saveDesktop(session);
  }
  const before = await store.bots();
  await app.close();
  assert.deepEqual(terminated.sort(), ['idle-false', 'idle-true']);
  for (const bot of before) assert.equal((await store.bot(bot.id)).paused, bot.paused);
  assert.ok((await store.desktops()).every((session) => session.status === 'stopped'));
  assert.equal((await store.tasks()).length, 0);
});
