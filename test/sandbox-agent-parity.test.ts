import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { testStore } from './helpers/model-database.ts';
import { guestRuntime } from './helpers/guest-runtime.ts';
import { Lab } from '../src/lab.ts';
import { toolResult } from '../shared/contracts/agent-values.ts';
import { record } from '../shared/contracts/validation.ts';
import type { AgentOptions, ModelResult, TranscriptMessage } from '../shared/contracts/model.ts';

const answer = (text: string): ModelResult => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const call = (id: string, name: string, input: Record<string, unknown>): ModelResult => ({
  stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }],
});
async function fixture(t: TestContext) {
  const store = await testStore(t);
  store.defaultModel = { provider: 'openai', model: 'test-model' };
  let now = Date.now();
  const lab = await Lab.open(store, {
    agentConfigured: true, modelProvider: 'openai', model: 'test-model',
    publicUrl: 'https://example.test', seconds: 900, port: 0, bridgeSecret: 'fixture',
  }, { dispatch: async () => 'fixture-workflow', terminate: async () => {}, reminderNow: () => now });
  t.after(() => lab.close());
  for (const id of ['scout', 'maker']) {
    const bot = await store.bot(id);
    await lab.updateBotProfile(id, { name: bot.name, enabledTools: [...bot.enabledTools, 'files'], expectedToolPolicyRevision: bot.toolPolicyRevision });
  }
  return { lab, store, advance: (milliseconds: number) => { now += milliseconds; } };
}
async function claimed(lab: Lab, taskId: string, botId = 'scout') {
  await lab.pump(botId);
  const task = await lab.store.task(taskId);
  assert.ok(task.attemptId);
  const identity = { attemptId: task.attemptId, executionId: `guest-${taskId}` };
  await lab.claimRun(taskId, identity);
  await lab.requestWorkspace(taskId, { ...identity, callId: 'agent', reason: 'Run the agent' }, false, true);
  const workspace = lab.desktop(botId);
  assert.ok(workspace);
  workspace.workspaceReady = true;
  const options = {
    getState: () => lab.taskContext(taskId, identity),
    event: (kind: string, text: string, metadata?: Record<string, unknown>) => lab.taskEvent(taskId, { ...identity, kind, text, metadata }),
    tool: async (input: Parameters<AgentOptions['tool']>[0]) => toolResult(await lab.taskTool(taskId, { ...input, ...identity })),
    action: async () => assert.fail('These tasks must not use the computer'),
  };
  return { identity, options, workspace };
}
function containsImage(messages: TranscriptMessage[]) {
  return messages.some((message) => message.content.some((block) => block.type === 'image'));
}

test('guest media, durable files, handoff return, reminders and routines retain their runtime behavior', { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const image = await f.store.saveArtifact({ name: 'fixture.png', mime: 'image/png', content: await sharp({ create: { width: 3, height: 2, channels: 3, background: '#ff0000' } }).png().toBuffer() });
  const task = await f.lab.submit('scout', 'Inspect the image, publish notes, delegate review, save a reminder and schedule', { artifactIds: [image.id] });
  const parent = await claimed(f.lab, task.id);
  const content = '  Exact Unicode notes: café 👋\nsecond line\n';
  let publishedID = '', childID = '', turn = 0;
  const parentGuest = guestRuntime(t, {
    ...parent.options,
    tool: async (input) => {
      const result = await parent.options.tool(input);
      if (input.name === 'publish_file') publishedID = String(result.id);
      if (input.name === 'handoff') childID = String(result.taskId);
      return result;
    },
    modelRequest: async (messages, state) => {
      assert.equal(state.desktop, null);
      assert.ok(containsImage(messages), 'decoded attachment pixels survive guest RPC and later turns');
      switch (turn++) {
        case 0: return call('write', 'write_file', { path: 'notes.md', content, expectedVersion: null });
        case 1: return call('publish', 'publish_file', { path: 'notes.md' });
        case 2: return call('delegate', 'handoff', { botId: 'maker', prompt: 'Review these exact notes', artifactIds: [publishedID] });
        case 3: return call('reminder', 'create_reminder', { message: 'Review the notes', delaySeconds: 60, timeZone: 'Europe/Paris' });
        case 4: return call('routine', 'create_routine', { name: 'Review notes', prompt: 'Review the latest notes', expression: '0 9 * * 1-5', timeZone: 'Europe/Paris' });
        default: return answer('Notes published, review delegated, scheduling saved.');
      }
    },
  });
  const parentResult = await parentGuest.run();
  assert.equal(parentResult, 'Notes published, review delegated, scheduling saved.');
  assert.equal(turn, 6);
  assert.equal((await f.store.artifact(publishedID, true)).content.toString(), content);
  assert.equal((await f.lab.files.get('scout', 'notes.md')).content.toString(), content);
  await assert.rejects(f.lab.files.get('maker', 'notes.md'), /not found/);
  assert.deepEqual((await f.store.task(childID)).artifactIds, [publishedID]);
  await f.lab.finishRun(task.id, { ...parent.identity, text: parentResult });

  const child = await claimed(f.lab, childID, 'maker');
  let childTurn = 0;
  const childGuest = guestRuntime(t, {
    ...child.options,
    modelRequest: async (messages, state) => {
      assert.equal(state.desktop, null);
      assert.ok(JSON.stringify(messages).includes('café'));
      if (childTurn++ === 0) return call('import', 'import_file', { path: 'review.md', artifactId: publishedID, expectedVersion: null });
      return answer('Reviewed the exact shared notes.');
    },
  });
  const childResult = await childGuest.run();
  await f.lab.finishRun(childID, { ...child.identity, text: childResult });
  assert.equal((await f.lab.files.get('maker', 'review.md')).content.toString(), content);
  assert.ok((await f.store.chats('scout')).some((message) => message.kind === 'handoff-result' && message.content.includes('Reviewed the exact shared notes.')));
  const reminders = (await f.lab.reminders.list('scout')).reminders;
  assert.equal(reminders.length, 1);
  const routines = (await f.lab.routines.list('scout')).routines;
  assert.equal(routines.length, 1);
  assert.equal(f.lab.routines.automaticRunsEnabled, false);
  f.advance(61_000);
  assert.equal((await f.lab.reminders.tick()).delivered, 1);
  assert.equal((await f.lab.reminders.tick()).delivered, 0);
  assert.equal((await f.store.tasks()).length, 2, 'reminder delivery creates no extra agent task');
  const manual = record(await f.lab.routines.operate('scout', 'run', { id: routines[0]!.id }, { requestId: 'manual-fixture-run' }));
  const routineTaskID = record(manual.occurrence).taskId;
  assert.equal(typeof routineTaskID, 'string');
  if (typeof routineTaskID !== 'string') assert.fail('Routine did not enqueue a task');
  const scheduled = await claimed(f.lab, routineTaskID);
  assert.equal(scheduled.workspace.id, parent.workspace.id, 'routine reuses this bot’s existing workspace');
  let routineTurn = 0;
  const routineGuest = guestRuntime(t, {
    ...scheduled.options,
    modelRequest: async (messages) => {
      if (routineTurn++ === 0) return call('routine-file', 'read_file', { path: 'notes.md' });
      assert.match(JSON.stringify(messages), /café/);
      return answer('Scheduled notes reviewed.');
    },
  });
  const routineResult = await routineGuest.run();
  await f.lab.finishRun(routineTaskID, { ...scheduled.identity, text: routineResult });
  assert.equal((await f.store.task(routineTaskID)).status, 'completed');
  assert.equal((await f.store.tasks()).length, 3);
  assert.equal(f.lab.sessions.size, 2, 'each bot uses one headless agent workspace');
  assert.ok([...f.lab.sessions.values()].every((session) => !session.computerRequested));
});

test('permission revocation during a guest model response prevents its queued file side effect', { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const task = await f.lab.submit('scout', 'Write a note');
  const claimedTask = await claimed(f.lab, task.id);
  let modelCalls = 0;
  const guest = guestRuntime(t, {
    ...claimedTask.options,
    modelRequest: async () => {
      modelCalls++;
      const bot = await f.store.bot('scout');
      await f.lab.updateBotProfile('scout', { name: bot.name, enabledTools: [], expectedToolPolicyRevision: bot.toolPolicyRevision });
      return call('forbidden-write', 'write_file', { path: 'should-not-exist.txt', content: 'blocked', expectedVersion: null });
    },
  });
  await assert.rejects(guest.run(), /no longer owns|paused|permission|revoked|enabled/i);
  assert.equal(modelCalls, 1);
  assert.equal((await f.lab.files.list('scout')).files.length, 0);
  assert.equal((await f.store.task(task.id)).status, 'interrupted');
});
