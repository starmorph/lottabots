import test from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './helpers/model-database.ts';
import { Lab } from '../src/lab.ts';
import { CORE_TOOL_IDS } from '../shared/contracts/tool-capability.ts';
import { availableTools } from '../src/agent/tools.ts';
import type { BotRecord } from '../shared/contracts/entities.ts';

const config = {
  port: 0, seconds: 600, publicUrl: 'https://example.test',
  bridgeSecret: 'b'.repeat(40), agentConfigured: true,
};
const marker = (threadId: string): NonNullable<BotRecord['multiplayerExecution']> => ({
  threadId, sourceBotId: 'scout', requesterUserId: 'guest', requesterWorkspaceId: 'guest-workspace',
});

test('shared conversation tools and model context cannot read owner or sibling state', async t => {
  const store = await testStore(t);
  const owner = await store.bot('scout');
  await store.saveBot({...owner, instructions: 'OWNER PRIVATE INSTRUCTIONS', enabledTools: [...CORE_TOOL_IDS]});
  const guest = await store.createBot({name: 'Guest execution', instructions: 'Explicit shared instructions', enabledTools: [...CORE_TOOL_IDS]}, 'guest');
  await store.saveBot({...guest, multiplayerExecution: marker('thread-a')});
  const sibling = await store.createBot({name: 'Other guest'}, 'sibling');
  await store.saveBot({...sibling, multiplayerExecution: marker('thread-b')});
  const secret = await store.saveArtifact({name: 'secret.txt', content: 'OWNER PRIVATE CONTENT', botId: owner.id});
  const other = await store.saveArtifact({name: 'other.txt', content: 'OTHER GUEST CONTENT', botId: sibling.id});
  const input = await store.saveArtifact({name: 'input.txt', content: 'SELECTED INPUT', botId: guest.id});
  await store.chat(owner.id, 'user', 'OWNER PRIVATE HISTORY');
  await store.chat(sibling.id, 'user', 'OTHER GUEST HISTORY');
  let granted = true;
  const lab = await Lab.open(store, config, {
    dispatch: async () => 'fixture-run', terminate: async () => {},
    authorizeMultiplayerExecution: async () => { if (!granted) throw new Error('Shared access revoked'); },
  });
  t.after(() => lab.close());
  const task = await lab.submit(guest.id, 'Use selected input', {artifactIds: [input.id]});
  await lab.pump(guest.id);
  const identity = {attemptId: (await store.task(task.id)).attemptId, executionId: 'worker-guest'};
  await lab.claimRun(task.id, identity);
  let index = 0;
  const call = (name: string, args: Record<string, unknown> = {}) => lab.taskTool(task.id, {...identity, epoch: 0, callId: `call-${index++}`, name, args});
  const context = await lab.taskContext(task.id, identity);
  assert.equal(context.bot.instructions, 'Explicit shared instructions');
  assert.deepEqual(context.teammates, []);
  assert.deepEqual(context.sandboxCredentials, []);
  assert.deepEqual(context.connectorTools, []);
  assert.doesNotMatch(JSON.stringify(context), /OWNER PRIVATE|OTHER GUEST/);
  const tools = availableTools(context).map(tool => tool.name);
  for (const name of ['create_bot', 'get_bot', 'update_bot', 'handoff', 'request_secret', 'list_secrets', 'manage_secret', 'create_routine', 'list_connector_tools', 'call_connector_tool']) {
    assert.ok(!tools.includes(name), `${name} is not advertised`);
    await assert.rejects(call(name, {botId: owner.id}), /unavailable|Connections are unavailable/);
  }
  for (const artifact of [secret, other]) {
    await assert.rejects(call('read_artifact', {id: artifact.id}), /unavailable/);
    await assert.rejects(call('read_document', {artifactId: artifact.id}), /unavailable/);
    await assert.rejects(call('import_file', {artifactId: artifact.id, path: 'stolen.txt', expectedVersion: null}), /unavailable/);
    await assert.rejects(call('save_artifact', {name: 'replace.txt', content: 'new', replacesArtifactId: artifact.id}), /unavailable/);
    await assert.rejects(call('create_document', {name: 'replace.docx', format: 'docx', title: 'Replace', replacesArtifactId: artifact.id}), /unavailable/);
    await assert.rejects(call('publish_file', {path: 'input.txt', replacesArtifactId: artifact.id}), /unavailable/);
  }
  await assert.rejects(call('list_skills', {botId: owner.id}), /unavailable/);
  await assert.rejects(call('read_skill', {botId: sibling.id, name: 'private'}), /unavailable/);
  assert.deepEqual((await call('list_artifacts') as {artifacts: {id: string}[]}).artifacts.map(a => a.id), [input.id]);
  assert.match(JSON.stringify(await call('read_artifact', {id: input.id})), /SELECTED INPUT/);
  await call('write_file', {path: 'notes.txt', content: 'only this conversation', expectedVersion: null});
  assert.match(JSON.stringify(await call('read_file', {path: 'notes.txt'})), /only this conversation/);
  assert.deepEqual((await lab.files.list(owner.id)).files, []);
  const state = await lab.state();
  assert.ok(!state.bots.some(bot => bot.id === guest.id || bot.id === sibling.id));
  assert.ok(!state.artifacts.some(artifact => artifact.id === input.id || artifact.id === other.id));
  // A private owner bot must explicitly use multiplayer APIs to access a guest thread.
  const personal = await lab.submit('maker', 'Work privately');
  await lab.pump('maker');
  const personalIdentity = {attemptId: (await store.task(personal.id)).attemptId, executionId: 'worker-owner'};
  await lab.claimRun(personal.id, personalIdentity);
  for (const name of ['get_bot', 'update_bot', 'list_skills', 'handoff'])
    await assert.rejects(lab.taskTool(personal.id, {...personalIdentity, callId: `owner-${name}`, name, args: {botId: guest.id}, epoch: 0}), /unavailable/);
  await assert.rejects(lab.taskTool(personal.id, {...personalIdentity, callId: 'owner-artifact', name: 'read_artifact', args: {id: input.id}, epoch: 0}), /unavailable/);
  await assert.rejects(lab.submit(guest.id, 'Steal private artifact', {artifactIds: [secret.id]}), /unavailable/);
  await assert.rejects(lab.submit(owner.id, 'Implicit guest artifact', {artifactIds: [input.id]}), /unavailable/);
  granted = false;
  await assert.rejects(call('read_artifact', {id: input.id}), /revoked/);
  await assert.rejects(lab.taskContext(task.id, identity), /revoked/);
  await assert.rejects(lab.finishRun(task.id, {...identity, text: 'late reply'}), /revoked/);
  await assert.rejects(lab.submit(guest.id, 'Another request'), /revoked/);
  // Owner may always stop revoked work without asking for new execution permission.
  await lab.pause(guest.id);
  assert.equal((await store.task(task.id)).status, 'interrupted');
});

test('internal execution fails closed without authorizer and shared-source queues serialize', async t => {
  const store = await testStore(t);
  const one = await store.createBot({name: 'One'}, 'one');
  const two = await store.createBot({name: 'Two'}, 'two');
  await store.saveBot({...one, multiplayerExecution: marker('one')});
  await store.saveBot({...two, multiplayerExecution: marker('two')});
  const dispatched: string[] = [];
  const deps = {dispatch: async (_name: string, id: unknown) => {dispatched.push(String(id)); return 'run';}, terminate: async () => {}};
  const closed = await Lab.open(store, config, deps);
  await assert.rejects(closed.submit(one.id, 'No hook'), /authorization is unavailable/);
  await closed.close();
  let granted = true;
  const lab = await Lab.open(store, config, {...deps, authorizeMultiplayerExecution: async () => {if (!granted) throw new Error('Shared access revoked');}});
  t.after(() => lab.close());
  const first = await lab.submit(one.id, 'First');
  const second = await lab.submit(two.id, 'Second');
  await Promise.all([lab.pump(one.id), lab.pump(two.id)]);
  assert.equal(dispatched.length, 1);
  assert.equal((await store.task(second.id)).status, 'queued');
  const personal = await lab.submit('scout', 'Owner work shares the logical bot queue');
  await lab.pump('scout');
  assert.equal((await store.task(personal.id)).status, 'queued');
  assert.equal(dispatched.length, 1);
  const identity = {attemptId: (await store.task(first.id)).attemptId, executionId: 'worker'};
  granted = false;
  await assert.rejects(lab.claimRun(first.id, identity), /revoked/);
  await lab.pause(one.id);
  await lab.pump(two.id);
  assert.equal((await store.task(second.id)).status, 'cancelled');
  assert.equal(dispatched.length, 1);
});

test('personal bot collaboration tools create one digest-bound draft and never dispatch a target', async t => {
  const store = await testStore(t);
  let calls = 0;
  const lab = await Lab.open(store, config, {
    dispatch: async () => 'fixture-run', terminate: async () => {},
    multiplayerTools: {execute: async context => { calls++; assert.equal(context.botId, 'scout'); return {id: 'draft-test', status: 'draft', ownerApprovalRequired: true}; }},
  });
  t.after(() => lab.close());
  const task = await lab.submit('scout','Please ask a company bot for help');
  await lab.pump('scout');
  const identity = {attemptId:(await store.task(task.id)).attemptId,executionId:'worker'};
  await lab.claimRun(task.id,identity);
  const names = availableTools(await lab.taskContext(task.id,identity)).map(tool => tool.name);
  assert.ok(names.includes('find_company_bots'));
  assert.ok(names.includes('request_bot_help'));
  assert.ok(names.includes('check_bot_request'));
  const input = {...identity,epoch:0,callId:'draft-request',name:'request_bot_help',args:{publicationId:'shared-bot',prompt:'Review the selected summary',artifactIds:[]}};
  const draft = await lab.taskTool(task.id,input);
  assert.deepEqual(await lab.taskTool(task.id,input),draft);
  assert.equal(calls,1);
  assert.equal((await store.tasks()).length,1);
  await assert.rejects(lab.taskTool(task.id,{...input,args:{...input.args,prompt:'Different content'}}),/input changed/);
  assert.equal(calls,1);
});
