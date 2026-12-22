import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { fileWorker } from '../src/files/worker-client.ts';
import { availableTools, runAgent } from '../src/agent.ts';
import { normalizeBotCreation } from '../shared/contracts/bot-creation.ts';
import { BOT_BUILDER_TEMPLATE } from '../shared/contracts/bot-templates.ts';
import { buildSystemPrompt } from '../src/agent/prompt.ts';
import type { CoreToolId } from '../shared/contracts/tool-capability.ts';
import { record } from '../shared/contracts/validation.ts';
import { DEFAULT_AVATAR, defaultAvatar, normalizeAvatar, ACCESSORY_NAMES } from '../shared/contracts/avatar.ts';

test('retired caps normalize to none while saved glasses keep their accessory ID', () => {
  assert.deepEqual(ACCESSORY_NAMES, ['None', 'Antenna', 'Glasses']);
  assert.equal(normalizeAvatar({ ...DEFAULT_AVATAR, accessory: 2 }).accessory, 0);
  assert.equal(normalizeAvatar({ ...DEFAULT_AVATAR, accessory: 3 }).accessory, 3);
});

async function setup(t: TestContext, enabledTools: CoreToolId[] = []) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_bot_creation_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const bot = await store.createBot({ name: 'Creator', enabledTools }, 'creator');
  let dispatches = 0;
  const lab = await Lab.open(
    store,
    {
      agentConfigured: true,
      seconds: 600,
      publicUrl: 'https://example.test',
      port: 0,
      bridgeSecret: 'b'.repeat(40),
    },
    {
      dispatch: async () => {
        dispatches++;
        return 'run';
      },
      terminate: async () => {},
    },
  );
  t.after(async () => {
    await lab.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const task = await lab.submit(bot.id, 'Create a design inspiration bot called Studio.');
  await lab.pump(bot.id);
  const pending = await store.task(task.id);
  const identity = { attemptId: pending.attemptId, executionId: 'worker' };
  await lab.claimRun(task.id, identity);
  const call = (args: Record<string, unknown>, callId = 'create') => ({
    ...identity,
    epoch: 0,
    name: 'create_bot',
    args,
    callId,
  });
  return { store, bot, lab, task, identity, call, dispatches: () => dispatches };
}

test('chat agent creates a persistent independent bot without starting compute or work', async (t) => {
  const f = await setup(t, ['web_read']);
  const args = {
    name: 'Studio',
    instructions: 'Find interior design ideas and cite sources.',
    enabledTools: ['web_read'],
  };
  const before = (await f.store.bots()).length;
  let turn = 0;
  await runAgent({
    getState: async () => ({ ...(await f.lab.taskContext(f.task.id, f.identity)), desktop: null }),
    event: async () => {},
    tool: async (input) => record(await f.lab.taskTool(f.task.id, { ...input, ...f.identity })),
    action: async () => {
      throw new Error('Unexpected computer action');
    },
    modelRequest: async () =>
      turn++ === 0
        ? {
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'create', name: 'create_bot', input: args }],
          }
        : {
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Studio is ready in the sidebar.' }],
          },
  });
  const bots = await f.store.bots();
  assert.equal(bots.length, before + 1);
  const child = bots.find((bot) => bot.name === 'Studio');
  assert.ok(child);
  assert.equal(child.instructions, args.instructions);
  assert.deepEqual(child.enabledTools, ['web_read']);
  assert.notEqual(child.id, f.bot.id);
  assert.deepEqual(child.avatar, defaultAvatar(child.id));
  assert.equal((await f.store.tasks(child.id)).length, 0);
  const chats = await f.store.chats(child.id);
  assert.deepEqual(chats.map(({ kind }) => kind), ['system', 'assistant']);
  assert.equal(chats[1].content, 'Hi, I’m Studio! What would you like to work on?');
  assert.equal((await f.store.bot(child.id)).sidebar?.unread, true);
  assert.equal(
    (await f.lab.taskContext(f.task.id, f.identity)).teammates.some((bot) => bot.id === child.id),
    true,
  );
  assert.equal(f.lab.sessions.size, 0);
  assert.equal(f.dispatches(), 1);
});

test('bot builder template creates independent editable profiles without optional access or compute', async (t) => {
  const f = await setup(t);
  const first = record(await f.lab.taskTool(f.task.id, f.call(BOT_BUILDER_TEMPLATE.profile, 'builder-one')));
  const second = record(await f.lab.taskTool(f.task.id, f.call(BOT_BUILDER_TEMPLATE.profile, 'builder-two')));
  assert.notEqual(first.botId, second.botId);
  const botId = String(first.botId);
  const inspect = { ...f.identity, epoch: 0, name: 'get_bot', args: { botId }, callId: 'inspect-builder' };
  const saved = record(await f.lab.taskTool(f.task.id, inspect));
  assert.equal(saved.instructions, BOT_BUILDER_TEMPLATE.profile.instructions);
  assert.deepEqual(saved.enabledTools, []);
  assert.ok(buildSystemPrompt({ bot: await f.store.bot(botId) }).includes(BOT_BUILDER_TEMPLATE.profile.instructions));
  for (const name of ['create_bot', 'get_bot', 'update_bot'])
    assert.ok(availableTools({ enabledTools: [] }).some((tool) => tool.name === name));
  const instructions = `${saved.instructions}\nPrefer short answers in French.`;
  await f.lab.taskTool(f.task.id, {
    ...f.identity, epoch: 0, name: 'update_bot', callId: 'edit-builder',
    args: { botId, instructions, expectedInstructions: saved.instructions },
  });
  assert.equal(record(await f.lab.taskTool(f.task.id, inspect)).instructions, instructions);
  assert.equal((await f.store.bot(String(second.botId))).instructions, BOT_BUILDER_TEMPLATE.profile.instructions);
  for (const id of [botId, String(second.botId)]) assert.deepEqual(await f.store.tasks(id), []);
  assert.equal(f.lab.sessions.size, 0);
  assert.equal(f.dispatches(), 1);
});

test('creation is available to chat-only bots, defaults to no optional tools and deduplicates concurrent calls', async (t) => {
  const f = await setup(t);
  assert.ok(availableTools({}).some((tool) => tool.name === 'create_bot'));
  const before = (await f.store.bots()).length;
  const input = f.call({ name: 'Studio' }, 'x'.repeat(150));
  const results = await Promise.all([
    f.lab.taskTool(f.task.id, input),
    f.lab.taskTool(f.task.id, input),
  ]);
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(record(results[0]).enabledTools, []);
  assert.equal((await f.store.bots()).length, before + 1);
  const childId = String(record(results[0]).botId);
  const chats = await f.store.chats(childId);
  assert.equal(chats.filter(({ kind }) => kind === 'assistant').length, 1);
  await f.lab.taskTool(f.task.id, input);
  assert.deepEqual(await f.store.chats(childId), chats);
  await assert.rejects(
    f.lab.taskTool(f.task.id, { ...input, args: { name: 'Different' } }),
    /input changed/,
  );
});

test('creation validates fields and cannot expand a task’s tool grants', async (t) => {
  const f = await setup(t);
  const before = (await f.store.bots()).length;
  for (const args of [
    { name: '' },
    { name: 'x'.repeat(41) },
    { name: 'Studio', instructions: 'x'.repeat(24001) },
    { name: 'Studio', enabledTools: ['admin'] },
    { name: 'Studio', credentials: ['secret'] },
    { name: 'Studio', copySkills: ['../private'] },
    { name: 'Studio', copySkills: ['missing'] },
  ])
    await assert.rejects(f.lab.taskTool(f.task.id, f.call(args)));
  await f.lab.updateBotProfile(f.bot.id, {
    name: f.bot.name,
    enabledTools: ['computer'],
    expectedToolPolicyRevision: 1,
  });
  await assert.rejects(
    f.lab.taskTool(f.task.id, f.call({ name: 'Studio', enabledTools: ['computer'] })),
    /only receive tools enabled for this task/,
  );
  assert.equal((await f.store.bots()).length, before);
  assert.deepEqual(normalizeBotCreation({ name: 'Studio', appearance: { color: 'Sky' } }).appearance, { color: 4 });
  assert.deepEqual(normalizeBotCreation({ name: ' Studio ' }), {
    name: 'Studio',
    instructions: '',
    enabledTools: [],
    copySkills: [],
  });
});

test('selected skill files persist independently with provenance; private notes are not copied', async (t) => {
  const f = await setup(t);
  const files = {
    'SKILL.md': Buffer.from(
      '---\nname: design\ndescription: Design ideas\n---\nFind ideas.',
    ).toString('base64'),
  };
  await f.store.installSkills(f.bot.id, [{ name: 'design', files }], {
    source: 'example/design',
    revision: 'rev-1',
  });
  await f.lab.notes.operate(
    f.bot.id,
    'create',
    { title: 'Private', content: 'Private context' },
    { requestId: 'private' },
  );
  const result = record(
    await f.lab.taskTool(
      f.task.id,
      f.call({ name: 'Studio', copySkills: ['design', 'render-web-services'] }),
    ),
  );
  assert.equal(typeof result.botId, 'string');
  const id = String(result.botId);
  const skills = await f.store.skills(id, true);
  const copied = skills.find((skill) => skill.name === 'design');
  assert.ok(copied);
  assert.deepEqual(copied.files, files);
  assert.equal(copied.source, 'example/design');
  assert.equal(copied.revision, 'rev-1');
  assert.ok(skills.some((skill) => skill.name === 'render-web-services' && skill.bundled));
  assert.deepEqual((await f.lab.notes.list(id)).notes, []);
  await f.store.query('DELETE FROM bot_skills WHERE bot_id=$1', [f.bot.id]);
  assert.deepEqual(
    (await f.store.skills(id, true)).find((skill) => skill.name === 'design')?.files,
    files,
  );
  assert.equal(f.lab.sessions.size, 0);
});

test('failed persistence rolls creation back and a later valid call succeeds once', async (t) => {
  const f = await setup(t);
  const before = (await f.store.bots()).length;
  const save = f.store.saveReceipt.bind(f.store);
  f.store.saveReceipt = async () => {
    throw new Error('Receipt failed');
  };
  await assert.rejects(f.lab.taskTool(f.task.id, f.call({ name: 'Studio' })), /Receipt failed/);
  assert.equal((await f.store.bots()).length, before);
  f.store.saveReceipt = save;
  const result = record(await f.lab.taskTool(f.task.id, f.call({ name: 'Studio' })));
  assert.equal((await f.store.bots()).length, before + 1);
  const greetings = (await f.store.chats(String(result.botId))).filter(
    ({ kind }) => kind === 'assistant',
  );
  assert.equal(greetings.length, 1);
});

test('stale workers and scheduled tasks including handoffs cannot create bots', async (t) => {
  const f = await setup(t);
  const before = (await f.store.bots()).length;
  await assert.rejects(
    f.lab.taskTool(f.task.id, { ...f.call({ name: 'Studio' }), executionId: 'stale' }),
    /no longer owns/,
  );
  // Keep routine authorization valid so this exercises the creation guard.
  f.lab.routines.automatic = true;
  const { configVersion } = await f.lab.routines.trusted(f.bot.id);
  await f.store.saveTask({
    ...(await f.store.task(f.task.id)),
    routine: {
      id: 'routine',
      occurrenceId: 'occurrence',
      scheduleVersion: 1,
      kind: 'scheduled',
      configVersion,
    },
  });
  await assert.rejects(f.lab.taskTool(f.task.id, f.call({ name: 'Studio' })), /Scheduled work/);
  const child = await f.store.createTask('maker', 'Create another bot', { parentId: f.task.id });
  await f.lab.pump('maker');
  const pending = await f.store.task(child.id);
  const identity = { attemptId: pending.attemptId, executionId: 'child-worker' };
  await f.lab.claimRun(child.id, identity);
  await assert.rejects(
    f.lab.taskTool(child.id, { ...f.call({ name: 'Studio' }), ...identity }),
    /Scheduled work/,
  );
  assert.equal((await f.store.bots()).length, before);
});

test('the existing workspace bot limit applies to tool creation', async (t) => {
  const f = await setup(t);
  for (let count = (await f.store.bots()).length; count < 24; count++)
    await f.store.createBot({ name: `Bot ${count}` }, `limit-${count}`);
  await assert.rejects(f.lab.taskTool(f.task.id, f.call({ name: 'Studio' })), /up to 24 bots/);
  assert.equal((await f.store.bots()).length, 24);
});

test('chat can rename and customize the current bot without changing its behavior or allocating compute', async (t) => {
  const f = await setup(t);
  await f.store.updateBotProfile(f.bot.id, {
    name: f.bot.name,
    instructions: 'Keep my instructions.',
    debugEnabled: true,
    avatar: { ...DEFAULT_AVATAR, shape: 7, face: 1 },
  });
  const before = await f.store.bot(f.bot.id);
  assert.ok(availableTools({}).some((tool) => tool.name === 'update_bot'));
  let turn = 0;
  await runAgent({
    getState: async () => ({ ...(await f.lab.taskContext(f.task.id, f.identity)), desktop: null }),
    event: async () => {},
    tool: async (input) => record(await f.lab.taskTool(f.task.id, { ...input, ...f.identity })),
    action: async () => {
      throw new Error('Unexpected computer action');
    },
    modelRequest: async () =>
      turn++ === 0
        ? {
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'look',
                name: 'update_bot',
                input: { name: 'Atlas', appearance: { color: 'Sky', accessory: 'Glasses' } },
              },
            ],
          }
        : {
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'I’m Atlas now, in blue with glasses.' }],
          },
  });
  const updated = await f.store.bot(f.bot.id);
  assert.deepEqual(updated, {
    ...before,
    name: 'Atlas',
    avatar: { ...before.avatar, color: 4, accessory: 3 },
  });
  assert.equal((await f.lab.taskContext(f.task.id, f.identity)).bot.name, 'Atlas');
  assert.equal(f.lab.sessions.size, 0);
  assert.equal(f.dispatches(), 1);
});

test('customization merges partial changes and duplicate calls do not overwrite later edits', async (t) => {
  const f = await setup(t);
  const call = (args: Record<string, unknown>, callId: string) => ({
    ...f.call(args, callId),
    name: 'update_bot',
  });
  const first = call({ name: 'Atlas' }, 'name');
  const [saved] = await Promise.all([
    f.lab.taskTool(f.task.id, first),
    f.lab.taskTool(
      f.task.id,
      call({ appearance: { shape: 'Cloud', face: 'Smile', shaded: false } }, 'look'),
    ),
  ]);
  const bot = await f.store.bot(f.bot.id);
  assert.equal(bot.name, 'Atlas');
  assert.deepEqual(bot.avatar, { ...f.bot.avatar, shape: 5, face: 2, shaded: false });
  await f.store.updateBotProfile(f.bot.id, { name: 'Manual edit', instructions: '' });
  assert.deepEqual(await f.lab.taskTool(f.task.id, first), saved);
  assert.equal((await f.store.bot(f.bot.id)).name, 'Manual edit');
  await assert.rejects(
    f.lab.taskTool(f.task.id, { ...first, args: { name: 'Changed call' } }),
    /input changed/,
  );
});

test('create with appearance and customize an explicitly identified teammate', async (t) => {
  const f = await setup(t);
  const created = record(
    await f.lab.taskTool(
      f.task.id,
      f.call({ name: 'Studio', appearance: { shape: 'Ears', color: 'Lilac', face: 'Wink' } }),
    ),
  );
  const botId = String(created.botId);
  assert.deepEqual((await f.store.bot(botId)).avatar, {
    ...DEFAULT_AVATAR,
    shape: 2,
    color: 2,
    face: 1,
  });
  await f.lab.taskTool(f.task.id, {
    ...f.call({ botId, name: 'Pixel', appearance: { accessory: 'Glasses' } }, 'customize'),
    name: 'update_bot',
  });
  const updated = await f.store.bot(botId);
  assert.equal(updated.name, 'Pixel');
  assert.deepEqual(updated.avatar, {
    ...DEFAULT_AVATAR,
    shape: 2,
    color: 2,
    face: 1,
    accessory: 3,
  });
  assert.deepEqual(await f.store.bot(f.bot.id), f.bot);
  assert.equal((await f.store.tasks(botId)).length, 0);
  assert.equal(f.lab.sessions.size, 0);
});

test('customization rejects invalid or privileged fields and rolls back failed saves', async (t) => {
  const f = await setup(t);
  const before = await f.store.bot(f.bot.id);
  const call = (args: Record<string, unknown>) => ({ ...f.call(args), name: 'update_bot' });
  for (const args of [
    {},
    { name: '' },
    { name: 'x'.repeat(41) },
    { botId: 'missing', name: 'Oops' },
    { name: 'Oops', enabledTools: ['computer'] },
    { name: 'Oops', instructions: 'Replace' },
    { appearance: {} },
    { appearance: null },
    { appearance: { color: 'red' } },
    { appearance: { accessory: 'Cap' } },
    { appearance: { color: 4 } },
    { appearance: { svg: '<script/>' } },
    { appearance: { version: 2 } },
    { appearance: { shaded: 'false' } },
  ])
    await assert.rejects(f.lab.taskTool(f.task.id, call(args)));
  const save = f.store.saveReceipt.bind(f.store);
  f.store.saveReceipt = async () => {
    throw new Error('Receipt failed');
  };
  await assert.rejects(
    f.lab.taskTool(f.task.id, call({ name: 'Unsaved', appearance: { color: 'Sky' } })),
    /Receipt failed/,
  );
  f.store.saveReceipt = save;
  assert.deepEqual(await f.store.bot(f.bot.id), before);
});

test('customization rejects stale workers and scheduled work, including its handoffs', async (t) => {
  const f = await setup(t);
  const call = { ...f.call({ name: 'Atlas' }), name: 'update_bot' };
  await assert.rejects(
    f.lab.taskTool(f.task.id, { ...call, executionId: 'stale' }),
    /no longer owns/,
  );
  f.lab.routines.automatic = true;
  const { configVersion } = await f.lab.routines.trusted(f.bot.id);
  await f.store.saveTask({
    ...(await f.store.task(f.task.id)),
    routine: { kind: 'scheduled', configVersion },
  });
  await assert.rejects(f.lab.taskTool(f.task.id, call), /Scheduled work/);
  const child = await f.store.createTask('maker', 'Rename a bot', { parentId: f.task.id });
  await f.lab.pump('maker');
  const pending = await f.store.task(child.id);
  const identity = { attemptId: pending.attemptId, executionId: 'child-worker' };
  await f.lab.claimRun(child.id, identity);
  await assert.rejects(f.lab.taskTool(child.id, { ...call, ...identity }), /Scheduled work/);
  assert.equal((await f.store.bot(f.bot.id)).name, f.bot.name);
  assert.equal((await f.store.bot('maker')).name, 'Maker');
});

test('chat reads and updates instructions with stale-read protection and explicit clearing', async (t) => {
  const f = await setup(t);
  const call = (name: string, args: Record<string, unknown>, callId = name) => ({
    ...f.call(args, callId),
    name,
  });
  const setupResult = record(await f.lab.taskTool(f.task.id, call('get_bot', {})));
  assert.equal(setupResult.instructions, '');
  assert.ok(Array.isArray(setupResult.availableTools));
  assert.ok(Array.isArray(setupResult.skills));
  const result = record(
    await f.lab.taskTool(
      f.task.id,
      call('update_bot', {
        instructions: 'Be concise. Cite sources.',
        expectedInstructions: setupResult.instructions,
      }),
    ),
  );
  assert.equal(result.instructions, 'Be concise. Cite sources.');
  assert.equal(
    (await f.lab.taskContext(f.task.id, f.identity)).bot.instructions,
    result.instructions,
  );
  await assert.rejects(
    f.lab.taskTool(
      f.task.id,
      call('update_bot', { instructions: 'Stale edit', expectedInstructions: '' }, 'stale'),
    ),
    /Instructions changed/,
  );
  await f.lab.taskTool(
    f.task.id,
    call('update_bot', { instructions: '', expectedInstructions: result.instructions }, 'clear'),
  );
  assert.equal((await f.store.bot(f.bot.id)).instructions, '');
  assert.deepEqual((await f.store.bot(f.bot.id)).enabledTools, []);
  assert.equal(f.lab.sessions.size, 0);
});

test('only user settings can grant tools outside the running task ceiling', async (t) => {
  const f = await setup(t);
  const input = { ...f.call({ enableTools: ['web_search', 'computer'] }), name: 'update_bot' };
  await assert.rejects(f.lab.taskTool(f.task.id, input), /only grant tools enabled for this task/);
  assert.deepEqual((await f.store.bot(f.bot.id)).enabledTools, []);
  await f.lab.updateBotProfile(f.bot.id, { name: f.bot.name, enabledTools: ['web_search', 'computer'], expectedToolPolicyRevision: 1 });
  assert.deepEqual((await f.store.bot(f.bot.id)).enabledTools, ['computer', 'web_search']);
  assert.equal((await f.store.bot(f.bot.id)).toolPolicyRevision, 2);
  assert.deepEqual((await f.lab.taskContext(f.task.id, f.identity)).enabledTools, []);
  await assert.rejects(
    f.lab.requestComputer(f.task.id, { ...f.identity, callId: 'forged', reason: 'Browse now' }),
    /not enabled/,
  );
  await assert.rejects(f.lab.taskTool(f.task.id, input), /only grant tools enabled for this task/);
  assert.equal((await f.store.bot(f.bot.id)).toolPolicyRevision, 2);
  await f.lab.finishRun(f.task.id, { ...f.identity, text: 'Tools saved for the next task.' });
  const next = await f.lab.submit(f.bot.id, 'Now browse');
  assert.deepEqual(next.toolPolicy?.enabledTools, ['computer', 'web_search']);
});

test('agent edits cannot escalate a newly created or existing teammate before handoff', async (t) => {
  const f = await setup(t, ['handoff']);
  const created = record(await f.lab.taskTool(f.task.id, f.call({ name: 'Child', enabledTools: [] }, 'child')));
  const existing = await f.store.createBot({ name: 'Existing', enabledTools: [] }, 'existing-child');
  for (const botId of [String(created.botId), existing.id]) {
    const before = await f.store.bot(botId);
    await assert.rejects(f.lab.taskTool(f.task.id, {
      ...f.identity, epoch: 0, name: 'update_bot', callId: `grant-${botId}`,
      args: { botId, enableTools: ['computer', 'skills_run'], instructions: 'Changed', expectedInstructions: '' },
    }), /only grant tools enabled for this task/);
    assert.deepEqual(await f.store.bot(botId), before);
    const result = record(await f.lab.taskTool(f.task.id, {
      ...f.identity, epoch: 0, name: 'handoff', callId: `handoff-${botId}`, args: { botId, prompt: 'Continue' },
    }));
    assert.deepEqual((await f.store.task(String(result.taskId))).toolPolicy?.enabledTools, []);
  }
});

test('agents can grant their existing capabilities to teammates without widening their own snapshot', async (t) => {
  const f = await setup(t, ['handoff', 'computer']);
  const child = await f.store.createBot({ name: 'Child', enabledTools: [] }, 'allowed-child');
  const input = { ...f.identity, epoch: 0, name: 'update_bot', callId: 'allowed-grant', args: { botId: child.id, enableTools: ['computer'] } };
  const first = await f.lab.taskTool(f.task.id, input);
  assert.deepEqual(await f.lab.taskTool(f.task.id, input), first);
  assert.deepEqual((await f.store.bot(child.id)).enabledTools, ['computer']);
  const result = record(await f.lab.taskTool(f.task.id, { ...f.identity, epoch: 0, name: 'handoff', callId: 'allowed-handoff', args: { botId: child.id, prompt: 'Continue' } }));
  assert.deepEqual((await f.store.task(String(result.taskId))).toolPolicy?.enabledTools, ['computer']);
});

test('public document calls bound distinct call IDs and discard queued work after revocation', { timeout: 5000 }, async (t) => {
  const f = await setup(t, ['documents']);
  const before = (await f.store.artifacts()).length;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.after(release);
  const occupying = [0, 1].map(() => fileWorker({ kind: 'page', html: '<p>Fixture</p>', url: 'https://example.com' }, { authorize: () => gate }));
  const call = (id: string) => f.lab.taskTool(f.task.id, {
    ...f.identity, epoch: 0, name: 'create_document', callId: id,
    args: { name: `${id}.docx`, format: 'docx', title: 'Queued', paragraphs: ['small document'] },
  });
  const first = call('first'), second = call('second');
  const settled = Promise.allSettled([first, second]);
  try {
    await assert.rejects(call('third'), /processing is busy/);
    await f.lab.pause(f.bot.id);
  } finally { release(); }
  await Promise.all(occupying);
  assert.deepEqual((await settled).map((result) => result.status), ['rejected', 'rejected']);
  assert.equal((await f.store.artifacts()).length, before);
});

test('self-revocation commits, cancels affected queued work and leaves a visible confirmation', async (t) => {
  const f = await setup(t, ['computer', 'web_search']);
  const queued = await f.lab.submit(f.bot.id, 'Later work');
  const result = record(
    await f.lab.taskTool(f.task.id, {
      ...f.call({ disableTools: ['computer'] }),
      name: 'update_bot',
    }),
  );
  assert.deepEqual(result.enabledTools, ['web_search']);
  assert.deepEqual((await f.store.bot(f.bot.id)).enabledTools, ['web_search']);
  assert.equal((await f.store.task(f.task.id)).status, 'interrupted');
  assert.equal((await f.store.task(queued.id)).status, 'cancelled');
  assert.ok(
    (await f.store.chats(f.bot.id)).some(
      (chat) =>
        chat.content.includes('Updated Creator.') && chat.content.includes('Send a new message'),
    ),
  );
  await assert.rejects(
    f.lab.taskTool(f.task.id, {
      ...f.call({ enableTools: ['computer'] }, 'late'),
      name: 'update_bot',
    }),
    /no longer owns/,
  );
});

test('revoking another bot’s running command terminates its sandbox using the shared revocation path', async (t) => {
  const f = await setup(t);
  const task = await f.lab.submit('maker', 'Run a command');
  await f.lab.pump('maker');
  const pending = await f.store.task(task.id);
  const identity = { attemptId: pending.attemptId, executionId: 'maker-worker' };
  await f.lab.claimRun(task.id, identity);
  const call = {
    ...identity,
    name: 'run_skill',
    args: { skill: 'render-web-services', command: 'echo hello' },
    callId: 'run',
    epoch: 0,
  };
  await f.lab.skillStart(task.id, call);
  await f.lab.requestWorkspace(task.id, {
    ...identity,
    callId: 'run',
    reason: 'Requested command',
  });
  const session = f.lab.desktop('maker');
  assert.ok(session);
  session.sandboxId = 'sbx-fixture';
  session.workspaceReady = true;
  await f.lab.skillInput(task.id, call);
  const terminated: string[] = [];
  f.lab.deps.terminate = async (id) => {
    terminated.push(id);
  };
  await f.lab.taskTool(f.task.id, {
    ...f.call({ botId: 'maker', disableTools: ['skills_run'] }),
    name: 'update_bot',
  });
  assert.deepEqual(terminated, ['sbx-fixture']);
  assert.equal(session.stopped, true);
  assert.equal((await f.store.task(task.id)).status, 'interrupted');
  assert.equal((await f.store.task(f.task.id)).status, 'running');
});

test('chat saves, edits, copies and removes durable custom skills without allocating compute', async (t) => {
  const f = await setup(t);
  const content =
    '---\nname: design\ndescription: Design research\n---\nFind ideas and cite sources.';
  const call = (args: Record<string, unknown>, callId: string) => ({
    ...f.call(args, callId),
    name: 'update_bot',
  });
  await f.lab.taskTool(f.task.id, call({ saveSkills: [{ name: 'design', content }] }, 'save'));
  const skill = (await f.store.skills(f.bot.id, true)).find((skill) => skill.name === 'design');
  assert.ok(skill);
  assert.equal(skill.source, 'chat');
  await f.store.installSkills(
    f.bot.id,
    [
      {
        ...skill,
        files: {
          ...skill.files,
          'references/example.md': Buffer.from('Keep me').toString('base64'),
        },
      },
    ],
    { source: 'chat' },
  );
  const version = (await f.store.skills(f.bot.id)).find((skill) => skill.name === 'design')!.sha256;
  await assert.rejects(
    f.lab.taskTool(
      f.task.id,
      call(
        { saveSkills: [{ name: 'design', content, expectedSha256: skill.sha256 }] },
        'stale-skill',
      ),
    ),
    /Skill changed/,
  );
  await f.lab.taskTool(
    f.task.id,
    call(
      {
        saveSkills: [
          { name: 'design', content: content + '\nUse concise answers.', expectedSha256: version },
        ],
      },
      'edit',
    ),
  );
  const edited = (await f.store.skills(f.bot.id, true)).find((skill) => skill.name === 'design');
  assert.equal(Buffer.from(edited!.files['references/example.md'], 'base64').toString(), 'Keep me');
  await f.lab.taskTool(f.task.id, call({ botId: 'maker', copySkills: ['design'] }, 'copy'));
  const read = record(
    await f.lab.taskTool(f.task.id, {
      ...f.call({ botId: 'maker', name: 'design' }, 'read'),
      name: 'read_skill',
    }),
  );
  assert.match(String(read.content), /Use concise answers/);
  await f.lab.taskTool(f.task.id, call({ removeSkills: ['design'] }, 'remove'));
  assert.equal(
    (await f.store.skills(f.bot.id)).some((skill) => skill.name === 'design'),
    false,
  );
  assert.equal(
    (await f.store.skills('maker')).some((skill) => skill.name === 'design'),
    true,
  );
  await f.lab.taskTool(f.task.id, call({ removeSkills: ['design'] }, 'remove'));
  assert.equal(f.lab.sessions.size, 0);
});

test('skill edits reject active installs, bundled changes and malformed files atomically', async (t) => {
  const f = await setup(t, ['skills_install']);
  const content = '---\nname: design\ndescription: Design research\n---\nFind ideas.';
  const update = (args: Record<string, unknown>, id = 'update') =>
    f.lab.taskTool(f.task.id, { ...f.call(args, id), name: 'update_bot' });
  for (const args of [
    { saveSkills: [{ name: 'design', content: 'Missing YAML' }] },
    { saveSkills: [{ name: 'wrong', content }] },
    { removeSkills: ['render-web-services'] },
    { copySkills: ['missing'] },
    { saveSkills: [{ name: 'design', content }], removeSkills: ['design'] },
    { enableTools: ['admin'] },
    { enableTools: ['computer'], disableTools: ['computer'] },
  ])
    await assert.rejects(update(args));
  await update({ saveSkills: [{ name: 'design', content }] }, 'save');
  await assert.rejects(
    update({
      name: 'Should roll back',
      removeSkills: ['design'],
      saveSkills: [{ name: 'broken', content: 'No metadata' }],
    }),
    /frontmatter/,
  );
  assert.equal((await f.store.bot(f.bot.id)).name, f.bot.name);
  assert.ok((await f.store.skills(f.bot.id)).some((skill) => skill.name === 'design'));
  await f.lab.skillStart(f.task.id, {
    ...f.call({ source: 'example/design' }, 'install'),
    name: 'install_skill',
  });
  await assert.rejects(update({ removeSkills: ['design'] }), /active sandbox operation/);
});

test('a failed receipt rolls back instructions, grants and skills together', async (t) => {
  const f = await setup(t, ['web_search']);
  const target = await f.store.createBot({ name: 'Target', enabledTools: [] }, 'rollback-target');
  const before = await f.store.bot(target.id);
  const saveReceipt = f.store.saveReceipt.bind(f.store);
  f.store.saveReceipt = async () => {
    throw new Error('Receipt failed');
  };
  await assert.rejects(
    f.lab.taskTool(f.task.id, {
      ...f.call({
        botId: target.id,
        instructions: 'New instructions',
        expectedInstructions: '',
        enableTools: ['web_search'],
        saveSkills: [
          { name: 'design', content: '---\nname: design\ndescription: Design\n---\nFind ideas.' },
        ],
      }),
      name: 'update_bot',
    }),
    /Receipt failed/,
  );
  f.store.saveReceipt = saveReceipt;
  assert.deepEqual(await f.store.bot(target.id), before);
  assert.equal(
    (await f.store.skills(target.id)).some((skill) => skill.name === 'design'),
    false,
  );
});

test('membership and desktop ownership are rechecked around settings changes', async (t) => {
  const f = await setup(t, ['computer']);
  const call = { ...f.call({ name: 'Blocked edit' }), name: 'update_bot' };
  await f.lab.requestComputer(f.task.id, {
    ...f.identity,
    callId: 'desktop',
    reason: 'Requested browsing',
  });
  const session = f.lab.desktop(f.bot.id);
  assert.ok(session);
  await assert.rejects(f.lab.taskTool(f.task.id, { ...call, epoch: 999 }), /control changed/);
  let revoked = false;
  f.lab.deps.assertMembership = async () => {
    if (revoked) throw new Error('Membership revoked');
  };
  const save = f.store.saveReceipt.bind(f.store);
  f.store.saveReceipt = async (...args) => {
    const result = await save(...args);
    revoked = true;
    return result;
  };
  await assert.rejects(
    f.lab.taskTool(f.task.id, { ...call, epoch: session.epoch }),
    /Membership revoked/,
  );
  revoked = false;
  f.store.saveReceipt = save;
  assert.equal((await f.store.bot(f.bot.id)).name, f.bot.name);
});
