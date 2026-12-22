import { createHash } from 'node:crypto';
import { saveProjectDrive, projectDrives } from '../src/project-drives/service.ts';
import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { verifyRenderFailure } from '../src/triggers/render-failure.ts';
import pg from 'pg';
import { once } from 'node:events';
import { Store, BOT_DEFAULTS } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { drainEventQueue, EVENT_QUEUE_LIMIT } from '../src/triggers/queue.ts';
import { RoutineService } from '../src/routines/service.ts';
import {
  publishCatalog,
  importTemplate,
  parseTemplate,
  previewSkillSync,
  syncSharedSkill,
  catalogRead,
  setCatalogPublished,
} from '../src/catalog/service.ts';
import { saveActionPolicy, listActionRequests, decideAction } from '../src/approvals/service.ts';
import {
  createTrigger,
  configureTrigger,
  receiveEvent,
  listTriggers,
} from '../src/triggers/service.ts';
import { ConnectionService } from '../src/connections/service.ts';
import { ConnectionRepository } from '../src/connections/repository.ts';
import { PluginRegistry } from '../src/connections/registry.ts';
import { requestConnection, finishConnectionRequest } from '../src/connections/setup-requests.ts';
import { record } from '../shared/contracts/validation.ts';
import type { CoreToolId } from '../shared/contracts/tool-capability.ts';

async function fixture(t: TestContext, enabledTools: CoreToolId[] = []) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_workspace_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  const bot = await store.createBot(
    { name: 'Builder', instructions: 'Create useful bots.', enabledTools },
    'builder',
  );
  const lab = await Lab.open(
    store,
    {
      agentConfigured: true,
      seconds: 600,
      publicUrl: 'https://example.test',
      port: 0,
      bridgeSecret: 'b'.repeat(40),
    },
    { dispatch: async () => 'run', terminate: async () => {} },
  );
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of cleanup) await close();
    if (!store.closed) await lab.close();
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const start = async () => {
    const task = await lab.submit(bot.id, 'Carry out the requested action');
    await lab.pump(bot.id);
    const pending = await store.task(task.id);
    const identity = { attemptId: pending.attemptId, executionId: randomUUID() };
    await lab.claimRun(task.id, identity);
    const call = (name: string, args: Record<string, unknown>, callId = name) => ({
      ...identity,
      name,
      args,
      callId,
      epoch: 0,
    });
    return { task, identity, call };
  };
  return { store, lab, bot, start, cleanup, schema, admin, url };
}
test('the inspector browses a sleeping bot’s assigned drive through its teammate and a file-only bot finds and reads the same file', async (t) => {
  const f = await fixture(t, ['files']);
  const peer = await f.store.createBot(
    { name: 'Reader', instructions: 'Read files.', enabledTools: ['files'] },
    'reader',
  );
  const drive = await saveProjectDrive(
    f.store,
    { label: 'Open drive', expectedRevision: 0, botIds: [f.bot.id, peer.id] },
    'open-drive',
  );
  const { createApp } = await import('../src/server.ts');
  const { Session } = await import('../src/session.ts');
  let base = '';
  const headers = { 'content-type': 'application/json', authorization: 'Bearer fixture-secret' };
  const story = 'projects/moved-story.md';
  const app = await createApp(
    {
      agentConfigured: true,
      seconds: 600,
      publicUrl: 'https://example.test',
      appUrl: 'http://127.0.0.1:4999',
      port: 0,
      bridgeSecret: 'fixture-secret',
    },
    {
      authenticate: (req) =>
        req.headers.cookie === 'fixture=user'
          ? { id: 'owner', expiresAt: Date.now() + 60000 }
          : null,
      terminate: async () => {},
      dispatch: async (name, ...args) => {
        if (name !== 'inspect-drive' && name !== 'edit-drive') return 'run';
        assert.equal(args.length, 1);
        const url = base + '/internal/drive-reads/' + args[0];
        const claim = await fetch(url + '/claim', { method: 'POST', headers, body: '{}' });
        assert.equal(claim.status, 200);
        const data = await claim.json();
        assert.equal(data.sandboxId, 'test-sandbox');
        const response =
          data.request.mode === 'upload'
            ? {
                path: data.request.path,
                bytes: Buffer.from(data.request.base64, 'base64').length,
                sha256: createHash('sha256')
                  .update(Buffer.from(data.request.base64, 'base64'))
                  .digest('hex'),
              }
            : data.request.mode === 'attachment'
              ? { base64: Buffer.from('The story').toString('base64') }
              : name === 'edit-drive'
                ? { path: data.request.path, bytes: 5, sha256: 'a'.repeat(64) }
                : ['read', 'snapshot'].includes(data.request.mode)
                  ? { content: 'The story', nextOffset: null }
                  : {
                      entries: [{ path: story, directory: false }],
                      nextOffset: null,
                      incomplete: false,
                    };
        const complete = await fetch(url + '/complete', {
          method: 'POST',
          headers,
          body: JSON.stringify(response),
        });
        assert.equal(complete.status, 200);
        return 'run';
      },
    },
    f.store,
  );
  f.cleanup.push(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  base = 'http://127.0.0.1:' + address.port;
  const url = base + '/api/bots/' + peer.id + '/drive-files';
  const operator = {
    cookie: 'fixture=user',
    origin: 'http://127.0.0.1:4999',
    'content-type': 'application/json',
  };
  assert.equal((await fetch(url)).status, 401);
  assert.deepEqual(await (await fetch(url, { headers: operator })).json(), {
    id: drive.id,
    label: 'Open drive',
    ready: false,
  });
  const session = new Session(300);
  Object.assign(session, {
    botId: f.bot.id,
    projectDriveId: drive.id,
    workspaceReady: true,
    sandboxId: 'test-sandbox',
    mode: 'agent',
  });
  app.lab.sessions.set(session.id, session);
  app.lab.latest.set(f.bot.id, session.id);
  const post = async (input: unknown) =>
    fetch(url, { method: 'POST', headers: operator, body: JSON.stringify(input) });
  assert.equal(
    (await (await post({ driveId: drive.id, mode: 'find', query: 'story' })).json()).entries[0]
      .path,
    story,
  );
  assert.equal(
    (await (await post({ driveId: drive.id, mode: 'read', path: story })).json()).content,
    'The story',
  );
  assert.ok(!(await post({ driveId: randomUUID(), mode: 'read', path: story })).ok);
  const source = Buffer.from('An uploaded draft');
  const upload = {
    driveId: drive.id,
    mode: 'upload',
    name: 'draft.md',
    base64: source.toString('base64'),
  };
  assert.deepEqual(await (await post(upload)).json(), { path: 'uploads/draft.md' });
  for (const [folder, path] of [['', 'draft.md'], ['projects/story', 'projects/story/draft.md']]) {
    assert.deepEqual(await (await post({ ...upload, folder })).json(), { path });
  }
  for (const folder of ['../other', '/outside', 'projects/.render-bots-stage', null]) {
    assert.ok(!(await post({ ...upload, folder })).ok);
  }
  const attached = await (await post({ ...upload, attach: true })).json();
  assert.deepEqual((await f.store.artifact(attached.id, true)).content, source);
  assert.ok(!(await post({ ...upload, name: '../draft.md' })).ok);
  const copy = await post({ driveId: drive.id, mode: 'snapshot', path: story });
  assert.equal(copy.status, 201);
  const artifact = await copy.json();
  assert.equal(artifact.mime, 'text/markdown');
  assert.equal((await f.store.artifact(artifact.id, true)).content.toString(), 'The story');
  const task = await app.lab.submit(f.bot.id, 'Find the story');
  await app.lab.pump(f.bot.id);
  const pending = await f.store.task(task.id);
  const identity = { attemptId: pending.attemptId, executionId: randomUUID() };
  await app.lab.claimRun(task.id, identity);
  session.activeTaskId = task.id;
  session.mode = 'agent';
  await f.store.saveTask({
    ...(await f.store.task(task.id)),
    sessionId: session.id,
    desktopEpoch: session.epoch,
  });
  const tool = (name: string, args: Record<string, unknown>) =>
    app.lab.taskTool(task.id, {
      ...identity,
      epoch: session.epoch,
      name,
      args,
      callId: randomUUID(),
    });
  assert.equal((await app.lab.taskContext(task.id, identity)).driveFilesAvailable, true);
  assert.deepEqual(await tool('find_drive_files', { query: 'story' }), {
    entries: [{ path: story, directory: false }],
    incomplete: false,
    nextOffset: null,
  });
  assert.deepEqual(await tool('search_files', { query: 'story' }), {
    matches: [],
    limit: 40,
    drive: { entries: [{ path: story, directory: false }], incomplete: false, nextOffset: null },
    readDriveFilesWith: 'read_drive_file',
  });
  const published = await tool('publish_drive_file', { path: story });
  assert.ok(
    published &&
      typeof published === 'object' &&
      'id' in published &&
      typeof published.id === 'string',
  );
  assert.equal((await f.store.artifact(published.id, true)).content.toString(), 'The story');
  assert.deepEqual(await tool('read_drive_file', { path: story }), {
    content: 'The story',
    nextOffset: null,
  });
  const change = {
    ...identity,
    epoch: session.epoch,
    name: 'create_drive_file',
    args: { path: 'projects/new.md', content: 'story' },
    callId: randomUUID(),
  };
  const saved = await app.lab.taskTool(task.id, change);
  assert.deepEqual(saved, { path: change.args.path, bytes: 5, sha256: 'a'.repeat(64) });
  assert.deepEqual(await app.lab.taskTool(task.id, change), saved);
  await f.store.query('DELETE FROM receipts WHERE task_id=$1 AND call_id=$2', [
    task.id,
    'async:' + change.callId,
  ]);
  await assert.rejects(app.lab.taskTool(task.id, change), /already dispatched/);
  assert.ok(
    !(await post({ driveId: drive.id, mode: 'edit', path: story, oldText: 'The', newText: 'A' }))
      .ok,
  );
  session.projectDriveId = randomUUID();
  await assert.rejects(tool('read_drive_file', { path: story }), /unavailable/);
  assert.equal((await (await fetch(url, { headers: operator })).json()).ready, false);
});

const skill = (text = 'Read sources carefully.') => ({
  name: 'research',
  files: {
    'SKILL.md': Buffer.from(
      `---\nname: research\ndescription: Research sources\n---\n${text}`,
    ).toString('base64'),
  },
});
const publish = (botId: string) => ({
  botId,
  label: 'Research assistant',
  description: 'Reusable instructions and skills',
  skillNames: ['research'],
  routineIds: [],
});

test('template revisions export selected setup and import independent paused bots exactly once', async (t) => {
  const f = await fixture(t, ['web_read']);
  await f.store.installSkills(f.bot.id, [skill()], { source: 'test' });
  await f.store.chat(f.bot.id, 'user', 'Private chat canary');
  const { routine } = await f.lab.routines.operate(
    f.bot.id,
    'create',
    {
      name: 'Research',
      prompt: 'Read new sources',
      expression: '0 9 * * *',
      timeZone: 'UTC',
      enabled: true,
    },
    { requestId: 'routine' },
  );
  const args = { ...publish(f.bot.id), routineIds: [routine.id] };
  const published = await publishCatalog(f.lab, 'template', args, 'publish');
  assert.equal(published.kind, 'template');
  assert.equal(JSON.stringify(published).includes('Private chat canary'), false);
  assert.deepEqual(await publishCatalog(f.lab, 'template', args, 'publish'), published);
  const imported = await importTemplate(
    f.lab,
    { id: published.id, revision: 1, name: 'Independent', enabledTools: [] },
    'import',
  );
  assert.deepEqual(
    await importTemplate(
      f.lab,
      { id: published.id, revision: 1, name: 'Independent', enabledTools: [] },
      'import',
    ),
    imported,
  );
  assert.deepEqual((await f.store.bot(imported.botId)).enabledTools, []);
  assert.equal((await f.store.tasks(imported.botId)).length, 0);
  assert.equal(
    (await f.store.skills(imported.botId)).some(({ name }) => name === 'research'),
    true,
  );
  const importedRoutines = await f.store.query<{ json: { enabled: boolean } }>(
    'SELECT json FROM routines WHERE bot_id=$1',
    [imported.botId],
  );
  assert.equal(importedRoutines[0].json.enabled, false);
  assert.equal(f.lab.sessions.size, 0);
  await f.store.updateBotProfile(f.bot.id, { name: f.bot.name, instructions: 'Version two' });
  await publishCatalog(f.lab, 'template', { ...args, id: published.id, expectedRevision: 1 }, 'v2');
  assert.equal((await catalogRead(f.store, published.id, 1)).revision, 1);
  assert.equal((await f.store.bot(imported.botId)).instructions, 'Create useful bots.');
  await assert.rejects(
    publishCatalog(f.lab, 'template', { ...args, id: published.id, expectedRevision: 1 }, 'stale'),
    /changed/,
  );
  await setCatalogPublished(
    f.store,
    { id: published.id, expectedRevision: 2, published: false },
    'unpublish',
  );
  await assert.rejects(
    importTemplate(f.lab, { id: published.id, revision: 1 }, 'unpublished'),
    /unpublished/,
  );
});

test('template parsing rejects private configuration, traversal, and privileged tool imports', async (t) => {
  const f = await fixture(t);
  const pkg = {
    format: 'render-bots-template',
    version: 1,
    profile: { name: 'Template', instructions: '', enabledTools: ['web_read'] },
    skills: [],
    routines: [],
  };
  assert.throws(() => parseTemplate({ ...pkg, credentials: 'secret' }), /Unsupported/);
  assert.throws(() =>
    parseTemplate({ ...pkg, skills: [{ ...skill(), files: { '../SKILL.md': 'eA==' } }] }),
  );
  assert.throws(
    () =>
      parseTemplate({
        ...pkg,
        routines: [
          {
            name: 'Private',
            prompt: 'Read',
            expression: '0 9 * * *',
            timeZone: 'UTC',
            artifactIds: ['private'],
          },
        ],
      }),
    /private artifact/,
  );
  await assert.rejects(
    importTemplate(f.lab, { package: pkg, enabledTools: ['computer'] }, 'bad'),
    /Select only/,
  );
  await assert.rejects(
    importTemplate(f.lab, { package: pkg, enabledTools: ['web_read'] }, 'elevate', []),
    /Select only/,
  );
  assert.equal((await f.store.bots()).length, BOT_DEFAULTS.length + 1);
});

test('shared skills preview immutable versions and reject local-edit conflicts before applying', async (t) => {
  const f = await fixture(t);
  await f.store.installSkills(f.bot.id, [skill()], { source: 'test' });
  const item = await publishCatalog(
    f.lab,
    'skill',
    { botId: f.bot.id, skillName: 'research', label: 'Research', description: 'Research sources' },
    'publish',
  );
  const target = await f.store.createBot({ name: 'Consumer' }, 'consumer');
  const input = { id: item.id, revision: 1, botId: target.id };
  const preview = await previewSkillSync(f.lab, input);
  assert.equal(preview.expectedSha256, null);
  assert.deepEqual(
    preview.files.map(({ path }) => path),
    ['SKILL.md'],
  );
  await f.store.installSkills(target.id, [skill('Local customization')], { source: 'chat' });
  await assert.rejects(
    syncSharedSkill(f.lab, { ...input, expectedSha256: preview.expectedSha256 }, 'stale'),
    /changed/,
  );
  const fresh = await previewSkillSync(f.lab, input);
  const result = await syncSharedSkill(
    f.lab,
    { ...input, expectedSha256: fresh.expectedSha256 },
    'sync',
  );
  assert.deepEqual(
    await syncSharedSkill(f.lab, { ...input, expectedSha256: fresh.expectedSha256 }, 'sync'),
    result,
  );
  assert.equal(
    (await f.store.skills(target.id)).find(({ name }) => name === 'research')?.source,
    `workspace-skill:${item.id}`,
  );
  await f.store.installSkills(f.bot.id, [skill('Updated source')], { source: 'chat' });
  const installed = (await f.store.skills(target.id, true)).find(({ name }) => name === 'research');
  assert.equal(
    Buffer.from(installed!.files['SKILL.md'], 'base64').toString().includes('Updated source'),
    false,
  );
});

test('approval queues block effects; exact approval permits one fresh user task only', async (t) => {
  const f = await fixture(t);
  await saveActionPolicy(f.store, f.bot.id, { version: 0, defaultDecision: 'ask', rules: [] });
  const first = await f.start();
  const input = first.call('create_bot', { name: 'Approved bot' });
  assert.equal(record(await f.lab.taskTool(first.task.id, input)).code, 'approval_required');
  assert.equal(record(await f.lab.taskTool(first.task.id, input)).code, 'approval_required');
  const [request] = await listActionRequests(f.store, f.bot.id);
  assert.equal((await listActionRequests(f.store, f.bot.id)).length, 1);
  assert.equal((await f.store.bots()).length, BOT_DEFAULTS.length + 1);
  await decideAction(f.store, f.bot.id, request.id, { decision: 'approve' });
  assert.equal(record(await f.lab.taskTool(first.task.id, input)).code, 'approval_required');
  await f.lab.finishRun(first.task.id, { ...first.identity, text: 'Waiting for a new request.' });
  const next = await f.start();
  const action = next.call('create_bot', { name: 'Approved bot' });
  assert.equal(typeof record(await f.lab.taskTool(next.task.id, action)).botId, 'string');
  assert.equal(record(await f.lab.taskTool(next.task.id, action)).code, 'approval_consumed');
  assert.equal((await f.store.bots()).length, BOT_DEFAULTS.length + 2);
  assert.equal(
    record(
      await f.lab.taskTool(
        next.task.id,
        next.call('create_bot', { name: 'Different bot' }, 'changed'),
      ),
    ).code,
    'approval_required',
  );
  assert.equal(
    (await listActionRequests(f.store, f.bot.id)).find(({ id }) => id === request.id)?.status,
    'consumed',
  );
});

test('denials, policy changes and stale workers cannot approve or execute queued actions', async (t) => {
  const f = await fixture(t);
  const policy = await saveActionPolicy(f.store, f.bot.id, {
    version: 0,
    defaultDecision: 'ask',
    rules: [{ category: 'bot_setup', tool: 'create_bot', decision: 'deny' }],
  });
  const run = await f.start();
  assert.equal(
    record(await f.lab.taskTool(run.task.id, run.call('create_bot', { name: 'Denied' }))).code,
    'action_denied',
  );
  assert.equal((await listActionRequests(f.store, f.bot.id)).length, 0);
  await assert.rejects(
    f.lab.taskTool(run.task.id, {
      ...run.call('update_bot', { name: 'Stale' }),
      executionId: 'wrong',
    }),
    /no longer owns/,
  );
  await f.lab.taskTool(run.task.id, run.call('update_bot', { name: 'New name' }));
  const [request] = await listActionRequests(f.store, f.bot.id);
  await saveActionPolicy(f.store, f.bot.id, { ...policy, defaultDecision: 'deny' });
  await assert.rejects(
    decideAction(f.store, f.bot.id, request.id, { decision: 'approve' }),
    /permissions changed/,
  );
  await assert.rejects(saveActionPolicy(f.store, f.bot.id, policy), /changed/);
  assert.equal((await f.store.bot(f.bot.id)).name, 'Builder');
});

test('command approvals reserve no execution; policy changes fence already reserved commands', async (t) => {
  const f = await fixture(t, ['skills_run']);
  const run = await f.start();
  const call = run.call('run_skill', { skill: 'render-web-services', command: 'echo hello' });
  const policy = await saveActionPolicy(f.store, f.bot.id, {
    version: 0,
    defaultDecision: 'ask',
    rules: [],
  });
  const blocked = await f.lab.skillStart(run.task.id, call);
  assert.equal(blocked.completed, true);
  assert.equal(await f.store.skillOperation(run.task.id, call.callId), undefined);
  await saveActionPolicy(f.store, f.bot.id, { ...policy, defaultDecision: 'allow' });
  assert.equal((await f.lab.skillStart(run.task.id, call)).completed, false);
  await f.lab.requestWorkspace(run.task.id, {
    ...run.identity,
    callId: call.callId,
    reason: 'Requested command',
  });
  const session = f.lab.desktop(f.bot.id)!;
  session.sandboxId = 'fixture-sandbox';
  session.workspaceReady = true;
  await saveActionPolicy(f.store, f.bot.id, { version: 2, defaultDecision: 'deny', rules: [] });
  await assert.rejects(f.lab.skillInput(run.task.id, call), /rules changed/);
  assert.equal((await f.store.skillOperation(run.task.id, call.callId))?.status, 'reserved');
});

test('the direct async-document entry point also requires action review', async (t) => {
  const f = await fixture(t, ['documents']);
  await saveActionPolicy(f.store, f.bot.id, { version: 0, defaultDecision: 'ask', rules: [] });
  const run = await f.start();
  const result = await f.lab.taskAsyncTool(
    run.task.id,
    run.call('create_document', {
      format: 'docx',
      name: 'report.docx',
      title: 'Report',
      paragraphs: ['Hello'],
    }),
  );
  assert.equal(record(result).code, 'approval_required');
  assert.equal((await f.store.query('SELECT id FROM artifacts')).length, 0);
});

async function eventFixture(t: TestContext, eventType = 'issue-created') {
  const f = await fixture(t);
  const routines = new RoutineService(f.store, { automatic: true });
  const context = { store: f.store, routines };
  const { routine } = await routines.operate(
    f.bot.id,
    'create',
    {
      name: 'On issue',
      prompt: 'Summarize the issue',
      trigger: 'webhook',
      timeZone: 'UTC',
      enabled: true,
    },
    { requestId: 'routine' },
  );
  const trigger = await createTrigger(
    context,
    { botId: f.bot.id, routineId: routine.id, eventType, maxPerHour: 2 },
    'trigger',
  );
  const configured = await configureTrigger(
    context,
    f.bot.id,
    trigger.id,
    { version: 1, enabled: true, rotate: true },
    'test-secret',
  );
  assert.ok(configured.token);
  const token = configured.token;
  const payload = {
    type: 'issue-created',
    sentAt: new Date().toISOString(),
    data: { issue: '123', description: 'Untrusted text' },
  };
  const send = (id = 'delivery-1', body: unknown = payload, bearer = token) =>
    receiveEvent(context, trigger.id, bearer, 'test-secret', id, body);
  return { ...f, context, routines, routine, trigger, token, payload, send };
}

test('authenticated event retries enqueue one task and never join the cron schedule', async (t) => {
  const f = await eventFixture(t);
  assert.equal(f.routine.nextRunAt, null);
  await f.routines.tick();
  assert.equal((await f.store.tasks(f.bot.id)).length, 0);
  const [first, repeated] = await Promise.all([f.send(), f.send()]);
  assert.deepEqual(first, repeated);
  assert.equal(first.status, 'queued');
  assert.ok(first.taskId);
  const task = await f.store.task(first.taskId);
  assert.equal(task.routine?.kind, 'scheduled');
  assert.match(task.prompt, /untrusted data/);
  assert.equal((await f.store.tasks(f.bot.id)).length, 1);
  await assert.rejects(
    f.send('delivery-1', { ...f.payload, data: { issue: '456' } }),
    /different content/,
  );
  const second = await f.send('delivery-2');
  assert.equal(second.status, 'pending');
  assert.equal(second.reason, 'bot_busy');
  const third = await f.send('delivery-3');
  assert.equal(third.status, 'pending');
  assert.equal((await listTriggers(f.store, f.bot.id))[0].pendingCount, 2);
  assert.equal(JSON.stringify(await listTriggers(f.store, f.bot.id)).includes('nonce'), false);
});

test('webhook chat presentation uses durable delivery provenance and preserves the original prompt', async (t) => {
  const f = await eventFixture(t);
  const delivery = await f.send();
  assert.ok(delivery.taskId);
  const original = (await f.store.chats(f.bot.id)).find((chat) => chat.taskId === delivery.taskId);
  assert.ok(original);
  const pasted = await f.store.createTask(f.bot.id, original.content);
  const state = await f.lab.state();
  const bot = state.bots.find((bot) => bot.id === f.bot.id)!;
  const message = bot.chats.find((chat) => chat.id === original.id)!;
  assert.equal(message.content, original.content);
  assert.equal(message.webhook?.instructions, f.routine.prompt);
  assert.deepEqual(JSON.parse(message.webhook!.payload!), f.payload);
  assert.equal(bot.chats.find((chat) => chat.taskId === pasted.id)?.webhook, undefined);
  assert.deepEqual(
    (await f.store.chats(f.bot.id)).find((chat) => chat.id === original.id),
    original,
  );
});

test('Render retries with new signed timestamps retain one durable event receipt', async (t) => {
  const f = await eventFixture(t, 'render-deployment-failed');
  const key = Buffer.alloc(32, 8);
  const raw = Buffer.from(
    JSON.stringify({
      type: 'deploy_ended',
      timestamp: new Date(Date.now() - 86400000).toISOString(),
      data: {
        id: 'evt-failure',
        serviceId: 'srv-fixture',
        serviceName: 'Fixture',
        status: 'failed',
      },
    }),
  );
  const send = async (seconds: number) => {
    const delivery = verifyRenderFailure(
      raw,
      {
        'webhook-id': 'evt-failure',
        'webhook-timestamp': String(seconds),
        'webhook-signature': `v1,${createHmac('sha256', key).update(`evt-failure.${seconds}.`).update(raw).digest('base64')}`,
      },
      {
        signingSecret: `whsec_${key.toString('base64')}`,
        triggerToken: f.token,
        workspaceId: 'tea-fixture',
      },
    );
    assert.ok(delivery);
    return receiveEvent(
      f.context,
      f.trigger.id,
      f.token,
      'test-secret',
      delivery.deliveryId,
      delivery.payload,
      undefined,
      delivery.authenticatedAt,
    );
  };
  const seconds = Math.floor(Date.now() / 1000);
  const first = await send(seconds);
  assert.equal(first.status, 'queued');
  assert.deepEqual(await send(seconds + 1), first);
  assert.equal((await f.store.tasks(f.bot.id)).length, 1);
});

test('webhooks reject forged, rotated, stale and disabled delivery; config changes stop admission', async (t) => {
  const f = await eventFixture(t);
  await assert.rejects(f.send('forged', f.payload, f.token + 'x'), /authorization/);
  await assert.rejects(
    f.send('stale', { ...f.payload, sentAt: new Date(0).toISOString() }),
    /timestamp/,
  );
  await assert.rejects(f.send('type', { ...f.payload, type: 'other' }), /Event type/);
  const rotated = await configureTrigger(
    f.context,
    f.bot.id,
    f.trigger.id,
    { version: 2, enabled: true, rotate: true },
    'test-secret',
  );
  await assert.rejects(f.send(), /unavailable/);
  assert.ok(rotated.token);
  await saveActionPolicy(f.store, f.bot.id, { version: 0, defaultDecision: 'deny', rules: [] });
  const skipped = await f.send('changed', f.payload, rotated.token);
  assert.equal(skipped.reason, 'configuration_changed');
  await configureTrigger(
    f.context,
    f.bot.id,
    f.trigger.id,
    { version: 3, enabled: false, rotate: false },
    'test-secret',
  );
  await assert.rejects(f.send('disabled', f.payload, rotated.token), /unavailable/);
  assert.equal((await f.store.tasks(f.bot.id)).length, 0);
});

test('chat connection requests install metadata without network, consent or implicit grants', async (t) => {
  const f = await fixture(t);
  let network = 0;
  const registry = new PluginRegistry([
    {
      id: 'fixture',
      version: '1.0.0',
      name: 'Fixture',
      description: 'Test fixture',
      skills: [],
      connections: [
        {
          id: 'service',
          name: 'Fixture service',
          transport: 'api',
          adapter: 'fixture',
          endpoint: 'https://service.example/mcp',
          authProfiles: ['none'],
          scopes: [],
        },
      ],
    },
  ]);
  registry.registerAdapter('fixture', () => {
    network++;
    return {
      listTools: async () => [
        { name: 'search', description: 'Search', effect: 'read', inputSchema: { type: 'object' } },
      ],
      callTool: async () => ({ content: [] }),
      close() {},
    };
  });
  const connections = await new ConnectionService({
    repository: new ConnectionRepository(f.store),
    registry,
    redirectUri: 'http://127.0.0.1:4320/api/connections/callback',
  }).init();
  t.after(() => connections.close());
  const args = { pluginId: 'fixture', definitionId: 'service', reason: 'Find project context' };
  const request = await requestConnection(f.store, connections, f.bot.id, args, 'request');
  assert.equal(network, 0);
  assert.deepEqual(await requestConnection(f.store, connections, f.bot.id, args, 'retry'), request);
  assert.deepEqual(await connections.toolsForBot(f.bot.id), []);
  await assert.rejects(
    finishConnectionRequest(f.store, connections, f.bot.id, request.id, 'completed'),
    /grant/,
  );
  assert.equal(request.connectionId, undefined);
  const connection = await connections.create({
    pluginId: 'fixture',
    definitionId: 'service',
    authProfile: 'none',
    trusted: true,
  });
  await connections.connect(connection.id, {
    sessionId: 'operator',
    sessionExpiresAt: Date.now() + 60000,
  });
  await connections.grant(connection.id, {
    botId: f.bot.id,
    tools: ['search'],
    allowWrites: false,
  });
  assert.equal(
    (await finishConnectionRequest(f.store, connections, f.bot.id, request.id, 'completed')).status,
    'completed',
  );
  assert.equal(network, 1);
  assert.deepEqual(await connections.toolsForBot('maker'), []);
});

test('tenant v14 maintenance upgrades to v15 and every feature table enforces workspace RLS', async (t) => {
  const { migrateTenancy } = await import('../src/tenancy/schema.ts');
  const { WORKSPACE_FEATURE_TABLES } = await import('../src/catalog/schema.ts');
  const { TenancyStore } = await import('../src/tenancy/store.ts');
  const { provisionIdentity } = await import('../src/tenancy/admin.ts');
  const url = process.env.TEST_DATABASE_URL!;
  const suffix = randomUUID().replaceAll('-', '');
  const schema = `test_features_${suffix}`,
    role = `features_${suffix}`,
    password = randomUUID();
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(
    `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`,
  );
  let tenancy: InstanceType<typeof TenancyStore> | undefined;
  t.after(async () => {
    await tenancy?.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`DROP ROLE ${role}`);
    await admin.end();
  });
  await migrateTenancy(url, { schema, runtimeRole: role });
  const a = await provisionIdentity(url, {
    schema,
    issuer: 'https://id.example',
    subject: 'alice',
  });
  const b = await provisionIdentity(url, { schema, issuer: 'https://id.example', subject: 'bob' });
  await admin.query(`SET search_path=${schema},pg_catalog`);
  for (const table of WORKSPACE_FEATURE_TABLES) await admin.query(`DROP TABLE ${table}`);
  await admin.query(
    'ALTER TABLE routine_occurrences DROP CONSTRAINT routine_occurrences_kind_check',
  );
  await admin.query(
    "ALTER TABLE routine_occurrences ADD CONSTRAINT routine_occurrences_kind_check CHECK(kind IN ('scheduled','manual'))",
  );
  await admin.query('UPDATE tenant_schema SET version=14 WHERE id=1');
  const runtime = new URL(url);
  runtime.username = role;
  runtime.password = password;
  await assert.rejects(TenancyStore.open(runtime.toString(), { schema }), /schema/);
  await migrateTenancy(url, { schema, runtimeRole: role });
  await migrateTenancy(url, { schema, runtimeRole: role });
  assert.equal((await admin.query('SELECT version FROM tenant_schema')).rows[0].version, 20);
  tenancy = await TenancyStore.open(runtime.toString(), { schema });
  const A = tenancy.scopedStore(a.workspaceId),
    B = tenancy.scopedStore(b.workspaceId);
  const botA = (await A.bots())[0].id,
    botB = (await B.bots())[0].id;
  const driveInput = { label: 'Research', expectedRevision: 0, botIds: [botA] };
  const driveA = await saveProjectDrive(A, driveInput, 'drive');
  assert.deepEqual(await projectDrives(B), []);
  await assert.rejects(saveProjectDrive(B, driveInput, 'foreign-bot'), /not found/);
  await assert.rejects(
    saveProjectDrive(
      B,
      { ...driveInput, id: driveA.id, botIds: [botB], expectedRevision: 1 },
      'foreign-drive',
    ),
    /changed/,
  );
  const context = {
    store: A,
    routines: new RoutineService(A, {
      automatic: true,
      context: async () => ({ authorization: a }),
    }),
    desktop: () => undefined,
  };
  const item = await publishCatalog(
    context,
    'template',
    { botId: botA, label: 'Private Alice template', description: 'Bot Hub only' },
    'publish',
  );
  await saveActionPolicy(A, botA, { version: 0, defaultDecision: 'ask', rules: [] });
  const { routine } = await context.routines.operate(
    botA,
    'create',
    { name: 'Event', prompt: 'Summarize', trigger: 'webhook', timeZone: 'UTC', enabled: true },
    { requestId: 'event' },
  );
  await createTrigger(
    context,
    { botId: botA, routineId: routine.id, eventType: 'event' },
    'trigger',
  );
  await A.query("INSERT INTO bot_action_requests(id,bot_id,json) VALUES ('request',$1,$2)", [
    botA,
    { id: 'request', botId: botA },
  ]);
  await A.query("INSERT INTO bot_event_deliveries(id,bot_id,json) VALUES ('delivery',$1,$2)", [
    botA,
    { id: 'delivery' },
  ]);
  await A.query("INSERT INTO bot_connection_requests(id,bot_id,json) VALUES ('connection',$1,$2)", [
    botA,
    { id: 'connection', botId: botA },
  ]);
  for (const table of WORKSPACE_FEATURE_TABLES) {
    assert.ok((await A.query(`SELECT * FROM ${table}`)).length, table);
    assert.deepEqual(await B.query(`SELECT * FROM ${table}`), [], table);
  }
  const driveB = await saveProjectDrive(B, { ...driveInput, botIds: [botB] }, 'drive');
  assert.notEqual(driveA.id, driveB.id);
  await assert.rejects(catalogRead(B, item.id), /not found/);
  await assert.rejects(
    B.query('INSERT INTO bot_action_rules(workspace_id,bot_id,json) VALUES ($1,$2,$3)', [
      a.workspaceId,
      botA,
      { version: 99 },
    ]),
    /Workspace data operation failed/,
  );
  const ownPolicy = await saveActionPolicy(B, botB, {
    version: 0,
    defaultDecision: 'deny',
    rules: [],
  });
  assert.equal(ownPolicy.version, 1);
  assert.equal((await listTriggers(B, botB)).length, 0);
  const [trigger] = await listTriggers(A, botA);
  const configured = await configureTrigger(
    context,
    botA,
    trigger.id,
    { version: trigger.version, enabled: true, rotate: true },
    'restore-secret',
    a,
  );
  assert.ok(configured.token);
  await tenancy.close();
  const { quarantineRestoredTenancy } = await import('../src/tenancy/admin.ts');
  await quarantineRestoredTenancy(url, {
    schema,
    expectedDatabase: (await admin.query<{ name: string }>('SELECT current_database() AS name'))
      .rows[0].name,
    operationId: randomUUID(),
  });
  const restored = (
    await admin.query<{ json: Record<string, unknown> }>(
      'SELECT json FROM bot_event_triggers WHERE id=$1',
      [trigger.id],
    )
  ).rows[0].json;
  assert.deepEqual((await admin.query('SELECT bot_id FROM project_drive_bots')).rows, []);
  assert.equal(restored.enabled, false);
  assert.equal(restored.nonce, undefined);
  assert.equal(restored.expiresAt, 0);
  const review = (
    await admin.query<{ json: Record<string, unknown> }>(
      "SELECT json FROM bot_action_requests WHERE id='request'",
    )
  ).rows[0].json;
  assert.equal(review.status, 'denied');
  assert.equal(review.expiresAt, 0);
  assert.equal(
    (await admin.query('SELECT id FROM workspace_catalog WHERE id=$1', [item.id])).rows.length,
    1,
  );
});

test('workspace HTTP mutations require a user and origin; webhook ingress requires its bearer capability', async (t) => {
  const f = await fixture(t);
  await f.lab.close();
  const { createApp } = await import('../src/server.ts');
  const config = {
    agentConfigured: true,
    seconds: 600,
    publicUrl: 'https://example.test',
    appUrl: 'http://127.0.0.1:4999',
    port: 0,
    bridgeSecret: 'test-secret',
  };
  const app = await createApp(
    config,
    {
      dispatch: async () => 'run',
      terminate: async () => {},
      authenticate: (req) =>
        req.headers.cookie === 'fixture=user'
          ? { id: 'user', expiresAt: Date.now() + 60000 }
          : null,
    },
    f.store,
  );
  f.cleanup.push(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const path = `/api/bots/${f.bot.id}/action-policy`;
  const body = JSON.stringify({ version: 0, defaultDecision: 'ask', rules: [] });
  assert.equal(
    (
      await fetch(base + path, {
        method: 'POST',
        body,
        headers: { origin: config.appUrl, 'content-type': 'application/json' },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(base + path, {
        method: 'POST',
        body,
        headers: {
          cookie: 'fixture=user',
          origin: 'https://attacker.example',
          'content-type': 'application/json',
        },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(base + path, {
        method: 'POST',
        body,
        headers: {
          cookie: 'fixture=user',
          origin: config.appUrl,
          'content-type': 'application/json',
        },
      })
    ).status,
    200,
  );
  const driveResponse = await fetch(base + '/api/project-drives', {
    method: 'POST',
    headers: { cookie: 'fixture=user', origin: config.appUrl, 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: 'drive',
      label: 'Research',
      expectedRevision: 0,
      botIds: [f.bot.id],
    }),
  });
  assert.equal(driveResponse.status, 200);
  const drive = await driveResponse.json();
  assert.deepEqual(
    await (
      await fetch(base + '/api/project-drives', { headers: { cookie: 'fixture=user' } })
    ).json(),
    [drive],
  );
  const event = await fetch(base + `/api/bots/${f.bot.id}/create-event-routine`, {
    method: 'POST',
    headers: { cookie: 'fixture=user', origin: config.appUrl, 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: 'event',
      name: 'New issue',
      prompt: 'Summarize',
      eventType: 'issue',
    }),
  });
  assert.equal(event.status, 201);
  const trigger = record(await event.json());
  assert.equal(trigger.enabled, false);
  const activate = await fetch(
    base + `/api/bots/${f.bot.id}/event-triggers/${String(trigger.id)}`,
    {
      method: 'POST',
      headers: {
        cookie: 'fixture=user',
        origin: config.appUrl,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ version: 1, enabled: true, rotate: true }),
    },
  );
  assert.equal(activate.status, 200);
  const configured = record(await activate.json());
  assert.equal(typeof configured.token, 'string');
  await app.lab.routines.operate(
    f.bot.id,
    'resume',
    { id: trigger.routineId },
    { requestId: 'resume' },
  );
  app.lab.routines.automatic = true;
  const payload = JSON.stringify({
    type: 'issue',
    sentAt: new Date().toISOString(),
    text: 'Example issue',
  });
  const hook = base + `/hooks/${String(trigger.id)}`;
  assert.equal(
    (
      await fetch(hook, {
        method: 'POST',
        body: payload,
        headers: { 'content-type': 'application/json', 'x-delivery-id': 'delivery' },
      })
    ).status,
    400,
  );
  const headers = {
    'content-type': 'application/json',
    'x-delivery-id': 'delivery',
    authorization: `Bearer ${String(configured.token)}`,
  };
  const received = await fetch(hook, { method: 'POST', body: payload, headers });
  assert.equal(received.status, 200);
  const receipt: unknown = await received.json();
  assert.deepEqual(
    await (await fetch(hook, { method: 'POST', body: payload, headers })).json(),
    receipt,
  );
  const controls = await fetch(base + `/api/bots/${f.bot.id}/workspace-tools`, {
    headers: { cookie: 'fixture=user' },
  });
  const text = await controls.text();
  assert.equal(text.includes(String(configured.token)), false);
  assert.equal(text.includes('nonce'), false);
});

test('owner migration preserves the library but invalidates webhook and review authority', async (t) => {
  const f = await eventFixture(t);
  const { migrateTenancy } = await import('../src/tenancy/schema.ts');
  const { migrateLegacyOwner } = await import('../src/tenancy/admin.ts');
  const drive = await saveProjectDrive(
    f.store,
    { label: 'Research', expectedRevision: 0, botIds: [f.bot.id] },
    'drive',
  );
  const item = await publishCatalog(
    f.lab,
    'template',
    { botId: f.bot.id, label: 'Preserved', description: 'Owner migration fixture' },
    'publish',
  );
  await saveActionPolicy(f.store, f.bot.id, { version: 0, defaultDecision: 'ask', rules: [] });
  const run = await f.start();
  await f.lab.taskTool(run.task.id, run.call('create_bot', { name: 'Needs review' }));
  const [request] = await listActionRequests(f.store, f.bot.id);
  await decideAction(f.store, f.bot.id, request.id, { decision: 'approve' });
  const suffix = randomUUID().replaceAll('-', ''),
    schema = `test_import_${suffix}`,
    role = `import_${suffix}`;
  await f.admin.query(
    `CREATE ROLE ${role} LOGIN PASSWORD '${randomUUID()}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`,
  );
  f.cleanup.push(async () => {
    await f.admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await f.admin.query(`DROP ROLE ${role}`);
  });
  await migrateTenancy(f.url, { schema, runtimeRole: role });
  await f.lab.close();
  await f.store.close();
  const owner = await migrateLegacyOwner(f.url, {
    schema,
    sourceSchema: f.schema,
    issuer: 'https://id.example',
    subject: 'owner',
  });
  const rows = await f.admin.query<{ json: Record<string, unknown> }>(
    `SELECT json FROM ${schema}.bot_event_triggers WHERE workspace_id=$1`,
    [owner.workspaceId],
  );
  assert.equal(rows.rows[0].json.enabled, false);
  assert.equal(rows.rows[0].json.nonce, undefined);
  const reviews = await f.admin.query<{ json: Record<string, unknown> }>(
    `SELECT json FROM ${schema}.bot_action_requests WHERE id=$1`,
    [request.id],
  );
  assert.equal(reviews.rows[0].json.status, 'denied');
  assert.equal(reviews.rows[0].json.expiresAt, 0);
  const templates = await f.admin.query<{ json: unknown }>(
    `SELECT json FROM ${schema}.workspace_catalog WHERE id=$1`,
    [item.id],
  );
  assert.deepEqual(templates.rows[0].json, item);
  assert.equal(
    (await f.admin.query(`SELECT id FROM ${schema}.project_drives`)).rows[0].id,
    drive.id,
  );
  assert.deepEqual(
    (await f.admin.query(`SELECT bot_id FROM ${schema}.project_drive_bots`)).rows,
    [],
  );
});

test('one event control enables the routine and keeps its existing secret through off/on', async (t) => {
  const f = await eventFixture(t);
  await f.routines.operate(f.bot.id, 'pause', { id: f.routine.id }, { requestId: 'pause-setup' });
  const enabled = await configureTrigger(
    f.context,
    f.bot.id,
    f.trigger.id,
    { version: 2, enabled: true, rotate: false, manageRoutine: true },
    'test-secret',
  );
  assert.equal(enabled.token, undefined);
  assert.equal(enabled.trigger.hasSecret, true);
  assert.equal((await f.routines.get(f.bot.id, f.routine.id)).enabled, true);
  assert.equal((await f.store.tasks(f.bot.id)).length, 0);
  await assert.rejects(
    configureTrigger(
      f.context,
      f.bot.id,
      f.trigger.id,
      { version: 2, enabled: false, rotate: false, manageRoutine: true },
      'test-secret',
    ),
    /changed/,
  );
  assert.equal((await f.routines.get(f.bot.id, f.routine.id)).enabled, true);
  await configureTrigger(
    f.context,
    f.bot.id,
    f.trigger.id,
    { version: 3, enabled: false, rotate: false, manageRoutine: true },
    'test-secret',
  );
  assert.equal((await f.routines.get(f.bot.id, f.routine.id)).enabled, false);
  await assert.rejects(f.send(), /unavailable/);
  await f.store.saveBot({
    ...(await f.store.bot(f.bot.id)),
    instructions: 'Use the newly reviewed read-only connection.',
  });
  await configureTrigger(
    f.context,
    f.bot.id,
    f.trigger.id,
    { version: 4, enabled: true, rotate: false, manageRoutine: true },
    'test-secret',
  );
  assert.equal(
    (await f.routines.get(f.bot.id, f.routine.id)).configVersion,
    (await f.routines.trusted(f.bot.id)).configVersion,
  );
  const result = await f.send();
  assert.equal(result.status, 'queued');
  assert.ok(result.taskId);
  assert.deepEqual(await f.send(), result);
  assert.equal((await f.store.tasks(f.bot.id)).length, 1);
});

test('turning off one event source does not pause a routine used by another enabled source', async (t) => {
  const f = await eventFixture(t);
  const second = await createTrigger(
    f.context,
    { botId: f.bot.id, routineId: f.routine.id, eventType: 'another-event' },
    'second-source',
  );
  await configureTrigger(
    f.context,
    f.bot.id,
    second.id,
    { version: 1, enabled: true, rotate: true, manageRoutine: true },
    'test-secret',
  );
  await configureTrigger(
    f.context,
    f.bot.id,
    f.trigger.id,
    { version: 2, enabled: false, rotate: false, manageRoutine: true },
    'test-secret',
  );
  assert.equal((await f.routines.get(f.bot.id, f.routine.id)).enabled, true);
});

async function finishQueued(store: Store, id: string, status: string, result: string) {
  await store.saveTask({ ...(await store.task(id)), status: 'running' });
  await store.finishTask(id, status, result);
}

test('event backlog drains FIFO after completion, survives service recreation, and delays at the hourly limit', async (t) => {
  const f = await eventFixture(t);
  let now = Date.now();
  f.routines.now = () => now;
  const first = await f.send('one');
  assert.ok(first.taskId);
  const second = await f.send('two');
  const third = await f.send('three');
  assert.equal(second.status, 'pending');
  assert.equal(third.status, 'pending');
  assert.equal(
    'pending' in second,
    false,
    'Private payload and authorization never enter the response',
  );
  await finishQueued(f.store, first.taskId, 'completed', 'done');
  const restarted = {
    store: f.store,
    routines: new RoutineService(f.store, { automatic: true, now: () => now }),
  };
  await Promise.all([drainEventQueue(restarted), drainEventQueue(restarted)]);
  const secondSaved = await f.send('two');
  assert.ok(secondSaved.taskId);
  assert.equal((await f.send('three')).status, 'pending');
  assert.equal((await f.store.tasks(f.bot.id)).length, 2);
  await finishQueued(f.store, secondSaved.taskId, 'completed', 'done');
  await drainEventQueue(restarted);
  assert.equal((await f.send('three')).reason, 'hourly_limit');
  assert.equal((await f.store.tasks(f.bot.id)).length, 2);
  now += 3600001;
  await drainEventQueue(restarted);
  const rows = await f.store.query<{ json: { taskId?: string; status: string } }>(
    'SELECT json FROM bot_event_deliveries WHERE id=$1',
    [third.id],
  );
  assert.ok(rows[0].json.taskId);
  assert.equal(rows[0].json.status, 'queued');
  await drainEventQueue(restarted);
  assert.equal((await f.store.tasks(f.bot.id)).length, 3);
  assert.equal((await listTriggers(f.store, f.bot.id))[0].pendingCount, 0);
});

test('a busy manual task and pause retain more than the task queue limit without consuming run allowance', async (t) => {
  const f = await eventFixture(t);
  const manual = await f.store.createTask(f.bot.id, 'Manual work');
  for (let i = 0; i < 12; i++) assert.equal((await f.send(`burst-${i}`)).status, 'pending');
  assert.equal((await f.store.tasks(f.bot.id)).length, 1);
  assert.equal((await listTriggers(f.store, f.bot.id))[0].pendingCount, 12);
  await finishQueued(f.store, manual.id, 'completed', 'done');
  const bot = await f.store.bot(f.bot.id);
  await f.store.saveBot({ ...bot, paused: true });
  await drainEventQueue(f.context);
  assert.equal((await f.send('burst-0')).reason, 'bot_paused');
  await f.store.saveBot({ ...bot, paused: false });
  await drainEventQueue(f.context);
  assert.equal((await f.send('burst-0')).status, 'queued');
  assert.equal((await f.store.tasks(f.bot.id)).length, 2);
});

test('backlog rechecks trigger and routine approval and never replays a failed investigation', async (t) => {
  const f = await eventFixture(t);
  const first = await f.send('first');
  assert.ok(first.taskId);
  await f.send('waiting');
  await finishQueued(f.store, first.taskId, 'failed', 'uncertain action');
  const bot = await f.store.bot(f.bot.id);
  await f.store.saveBot({ ...bot, paused: true });
  await drainEventQueue(f.context);
  assert.equal((await f.send('waiting')).reason, 'bot_paused');
  await f.store.saveBot({
    ...bot,
    paused: false,
    instructions: 'Changed permissions require approval',
  });
  await drainEventQueue(f.context);
  assert.equal((await f.send('waiting')).reason, 'configuration_changed');
  await configureTrigger(
    f.context,
    f.bot.id,
    f.trigger.id,
    { version: 2, enabled: false, rotate: false },
    'test-secret',
  );
  await drainEventQueue(f.context);
  assert.equal((await listTriggers(f.store, f.bot.id))[0].pendingCount, 1);
  await configureTrigger(
    f.context,
    f.bot.id,
    f.trigger.id,
    { version: 3, enabled: true, rotate: false, manageRoutine: true },
    'test-secret',
  );
  await drainEventQueue(f.context);
  assert.equal((await f.send('waiting')).status, 'queued');
  assert.equal((await f.store.task(first.taskId)).status, 'failed');
  assert.equal((await f.store.tasks(f.bot.id)).length, 2);
});

test('queue persistence failure rolls back admission and saturation rejects without acknowledging a lost event', async (t) => {
  const f = await eventFixture(t);
  const manual = await f.store.createTask(f.bot.id, 'Busy');
  const queued = await f.send('seed');
  await f.store.query(
    `INSERT INTO bot_event_deliveries(id,bot_id,json)
    SELECT 'capacity-'||i,$1,(SELECT json FROM bot_event_deliveries WHERE id=$2)||jsonb_build_object('id','capacity-'||i,'queuePosition',i+1)
    FROM generate_series(1,$3) i`,
    [f.bot.id, queued.id, EVENT_QUEUE_LIMIT - 1],
  );
  await assert.rejects(f.send('overflow'), /queue is full/);
  assert.equal((await f.send('seed')).id, queued.id, 'Dedupe still works when the queue is full');
  assert.equal((await f.store.tasks(f.bot.id)).length, 1);
  await f.store.query("DELETE FROM bot_event_deliveries WHERE id LIKE 'capacity-%'");
  await finishQueued(f.store, manual.id, 'completed', 'done');
  await f.store.query(
    `CREATE FUNCTION fail_delivery_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture unavailable'; END $$`,
  );
  await f.store.query(
    'CREATE TRIGGER fail_delivery BEFORE UPDATE ON bot_event_deliveries FOR EACH ROW EXECUTE FUNCTION fail_delivery_update()',
  );
  await drainEventQueue(f.context);
  assert.equal(
    (await f.store.tasks(f.bot.id)).length,
    1,
    'Task creation rolled back with its delivery update',
  );
  assert.equal((await f.send('seed')).status, 'pending');
  await f.store.query('DROP TRIGGER fail_delivery ON bot_event_deliveries');
  await drainEventQueue(f.context);
  assert.equal((await f.store.tasks(f.bot.id)).length, 2);
});

test('accepted event survives closing and reopening Postgres storage without duplicate admission', async (t) => {
  const f = await eventFixture(t);
  const manual = await f.store.createTask(f.bot.id, 'Busy before shutdown');
  const receipt = await f.send('survive-restart');
  assert.equal(receipt.status, 'pending');
  await finishQueued(f.store, manual.id, 'completed', 'done');
  await f.lab.close();
  await f.store.close();
  const store = await Store.open(f.url, { schema: f.schema });
  f.cleanup.push(() => store.close());
  const context = { store, routines: new RoutineService(store, { automatic: true }) };
  await drainEventQueue(context);
  await drainEventQueue(context);
  const tasks = await store.tasks(f.bot.id);
  assert.equal(tasks.length, 2);
  const replay = await receiveEvent(
    context,
    f.trigger.id,
    f.token,
    'test-secret',
    'survive-restart',
    f.payload,
  );
  assert.equal(replay.id, receipt.id);
  assert.ok(replay.taskId);
  assert.match((await store.task(replay.taskId)).prompt, /Untrusted text/);
  assert.equal((await listTriggers(store, f.bot.id))[0].pendingCount, 0);
});

test('project drive membership controls sandbox claims and survives replacement', async (t) => {
  const { lab, store, bot } = await fixture(t);
  const other = (await store.bots()).find((item) => item.id !== bot.id)!;
  const input = { label: 'Research', expectedRevision: 0, botIds: [bot.id, other.id] };
  const drive = await saveProjectDrive(store, input, 'first');
  assert.deepEqual(await saveProjectDrive(store, input, 'first'), drive);
  await assert.rejects(
    saveProjectDrive(store, { ...input, label: 'Duplicate' }, 'second'),
    /already has/,
  );
  const claims = { kind: 'desktop', executionId: randomUUID(), projectDriveVersion: 1 };
  const a = await lab.start(bot.id, undefined, false);
  const b = await lab.start(other.id, undefined, false);
  await assert.rejects(lab.claim(a, { ...claims, projectDriveVersion: undefined }), /worker/);
  assert.deepEqual(await lab.claim(a, claims), {
    ok: true,
    projectDriveId: drive.id,
    projectDriveBotId: bot.id,
  });
  assert.deepEqual(await lab.claim(b, claims), {
    ok: true,
    projectDriveId: drive.id,
    projectDriveBotId: other.id,
  });
  const update = { id: drive.id, label: 'Edited', expectedRevision: 1, botIds: [other.id] };
  await assert.rejects(saveProjectDrive(store, update, 'edit'), /Stop/);
  await lab.stop(a, false);
  await assert.rejects(saveProjectDrive(store, update, 'edit'), /confirm cleanup/);
  // The trusted worker confirms that it never issued a create before it stopped.
  a.cleanupConfirmed = true;
  await store.saveDesktop(a);
  const replacement = await lab.start(bot.id, undefined, false);
  assert.equal((await lab.claim(replacement, claims)).projectDriveId, drive.id);
  replacement.sandboxId = 'sbx-tested';
  await lab.stop(replacement, false);
  await saveProjectDrive(store, update, 'edit');
  assert.deepEqual((await projectDrives(store))[0].botIds, [other.id]);
  await assert.rejects(saveProjectDrive(store, update, 'stale'), /changed/);
  const detached = await lab.start(bot.id, undefined, false);
  assert.deepEqual(await lab.claim(detached, { kind: 'desktop', executionId: randomUUID() }), {
    ok: true,
  });
});
