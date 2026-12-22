import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testStore } from './database.mjs';
import { Lab } from '../src/lab.ts';
import { Session } from '../src/session.ts';
import { runAgent } from '../src/agent.ts';
const config = {
  publicUrl: 'https://example.test',
  seconds: 600,
  agentConfigured: true
};
const settle = () => new Promise(resolve => setImmediate(resolve));
async function setup() {
  const store = await testStore(),
    dispatches = [],
    terminated = [];
  const lab = await Lab.open(store, config, {
    dispatch: async (...args) => {
      dispatches.push(args);
      return `run-${dispatches.length}`;
    },
    terminate: async id => terminated.push(id)
  });
  return {
    store,
    lab,
    dispatches,
    terminated
  };
}
async function ready(lab, id) {
  const s = await lab.start(id);
  s.status = 'ready';
  s.frame = Buffer.from([255, 216, 255, 217]);
  s.frameAt = Date.now();
  return s;
}
async function claimTask(lab,store,s,input) {
  const task=await store.task(input.taskId);
  const identity={attemptId:task.attemptId,executionId:input.executionId};
  await lab.claimRun(task.id,identity);
  if(s)await lab.requestComputer(task.id,{...identity,callId:'start',reason:'Test needs this computer'});
}
async function taskTool(lab,store,input) {
  const task=await store.task(input.taskId);
  return lab.taskTool(task.id,{attemptId:task.attemptId,executionId:task.executionId,...input});
}
async function finishTask(lab,store,input) {
  const task=await store.task(input.taskId);
  return lab.finishRun(task.id,{attemptId:task.attemptId,executionId:task.executionId,...input});
}
async function running(lab, store, id, prompt = 'Work') {
  const s = await ready(lab, id);
  const task = await lab.submit(id, prompt);
  await lab.tick();
  await claimTask(lab,store,s, {
    kind: 'agent',
    executionId: `exec-${task.id}`,
    taskId: task.id
  });
  return {
    s,
    task: await store.task(task.id)
  };
}
test('three bots dispatch independently, with one active task per desktop', async () => {
  const {
    store,
    lab,
    dispatches
  } = await setup();
  const sessions = await Promise.all(['scout', 'maker', 'reviewer'].map(id => ready(lab, id)));
  assert.equal(new Set(sessions.map(s => s.id)).size, 3);
  assert.equal(new Set(sessions.map(s => s.token)).size, 3);
  const tasks = await Promise.all(['scout', 'maker', 'reviewer'].map(async id => await lab.submit(id, `Task for ${id}`)));
  await lab.tick();
  assert.equal(dispatches.filter(x => x[0] === 'run-bot').length, 3);
  const second = await lab.submit('scout', 'Second task');
  await lab.tick();
  assert.equal((await store.task(second.id)).status, 'queued');
  for (let i = 0; i < 3; i++) await claimTask(lab,store,sessions[i], {
    kind: 'agent',
    executionId: `e${i}`,
    taskId: tasks[i].id
  });
  await finishTask(lab,store, {
    taskId: tasks[0].id,
    text: 'Done'
  });
  await lab.pump('scout');
  assert.equal((await store.task(second.id)).status, 'dispatching');
  assert.equal((await store.task(tasks[1].id)).status, 'running');
  await lab.close();
  await store.close();
});
test('handoff shares immutable artifacts, deduplicates tools, and sends results back', async () => {
  const {
    store,
    lab
  } = await setup();
  const {
    s,
    task
  } = await running(lab, store, 'scout');
  const artifact = await taskTool(lab,store, {
    taskId: task.id,
    epoch: s.epoch,
    callId: 'a',
    name: 'save_artifact',
    args: {
      name: 'findings.md',
      content: '# Evidence\nA public source.',
      mime: 'text/markdown'
    }
  });
  const input = {
    taskId: task.id,
    epoch: s.epoch,
    callId: 'h',
    name: 'handoff',
    args: {
      botId: 'maker',
      prompt: 'Draft from these findings',
      artifactIds: [artifact.id]
    }
  };
  const handoff = await taskTool(lab,store, input);
  assert.deepEqual(await taskTool(lab,store, input), handoff);
  assert.equal((await store.tasks('maker')).length, 1);
  assert.deepEqual((await store.task(handoff.taskId)).artifactIds, [artifact.id]);
  await lab.tick();
  assert.equal(lab.desktop('maker'),undefined);
  await lab.pump('maker');
  await claimTask(lab,store,null, {
    kind: 'agent',
    executionId: 'm',
    taskId: handoff.taskId
  });
  const read = await taskTool(lab,store, {
    taskId: handoff.taskId,
    epoch: 0,
    callId: 'r',
    name: 'read_artifact',
    args: {
      id: artifact.id
    }
  });
  assert.match(read.content, /A public source/);
  await finishTask(lab,store, {
    taskId: handoff.taskId,
    text: 'Draft is ready'
  });
  assert.ok((await store.chats('scout')).some(c => c.kind === 'handoff-result' && c.content.includes('Draft is ready')));
  assert.equal((await store.artifact(artifact.id, true)).content.toString(), '# Evidence\nA public source.');
  await lab.close();
  await store.close();
});
test('takeover fences late actions and prevents stale finishes from touching another task', async () => {
  const {
    store,
    lab
  } = await setup();
  const {
    s,
    task
  } = await running(lab, store, 'scout');
  const epoch = s.epoch;
  await lab.pause('scout');
  await assert.rejects(async () => await lab.authorizeTask(s, task.id, epoch), /no longer/);
  await assert.rejects(async () => await taskTool(lab,store, {
    taskId: task.id,
    epoch,
    callId: 'late',
    name: 'handoff',
    args: {
      botId: 'maker',
      prompt: 'late'
    }
  }), /no longer/);
  const second = await lab.submit('scout', 'New work');
  await lab.resume('scout');
  await lab.tick();
  assert.equal((await store.task(second.id)).status, 'dispatching');
  assert.deepEqual(await finishTask(lab,store, {
    taskId: task.id,
    text: 'Late result'
  }), {
    ignored: true
  });
  assert.equal(s.activeTaskId, null);
  assert.equal((await store.tasks('maker')).length, 0);
  await lab.close();
  await store.close();
});
test('unknown dispatch is not retried and explicit queue resume does not replay interrupted work', async () => {
  const {
    store,
    lab,
    dispatches
  } = await setup();
  await ready(lab, 'scout');
  lab.deps.dispatch = async () => {
    throw new Error('connection lost');
  };
  const task = await lab.submit('scout', 'Uncertain work');
  await lab.tick();
  assert.equal((await store.task(task.id)).status, 'interrupted');
  assert.equal((await store.bot('scout')).paused, true);
  await lab.resume('scout');
  await lab.tick();
  assert.equal((await store.task(task.id)).status, 'interrupted');
  assert.equal(dispatches.length, 1);
  await lab.close();
  await store.close();
});
test('disk restart preserves chats, artifacts, bot settings and queues without replaying running tasks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-bots-test-')),
    path = join(dir, 'state.sqlite');
  let store = await testStore(path);
  const lab = await Lab.open(store, config, {
    dispatch: async () => 'run',
    terminate: async () => {}
  });
  const {
    s,
    task
  } = await running(lab, store, 'scout', 'Remember this task');
  const queued = await lab.submit('scout', 'Next queued task');
  await lab.tick();
  await store.saveBot({
    ...(await store.bot('scout')),
    name: 'Researcher'
  });
  await store.saveDesktop(s);
  const artifact = await store.saveArtifact({
    name: 'saved.txt',
    content: 'Survives restart'
  });
  await store.close();
  store = await testStore(path);
  const launches = [];
  const restarted = await Lab.open(store, config, {
    dispatch: async (...args) => launches.push(args),
    terminate: async () => {}
  });
  assert.equal((await store.bot('scout')).name, 'Researcher');
  assert.equal((await store.task(task.id)).status, 'interrupted');
  assert.equal((await store.task(queued.id)).status, 'queued');
  assert.equal((await store.bot('scout')).paused, true);
  assert.equal((await store.artifact(artifact.id, true)).content.toString(), 'Survives restart');
  assert.ok((await store.chats('scout')).some(c => c.content === 'Remember this task'));
  await restarted.tick();
  assert.equal(launches.length, 0);
  assert.equal(restarted.desktop('scout').stopped, true);
  await restarted.close();
  await store.close();
  rmSync(dir, {
    recursive: true,
    force: true
  });
});
test('handoff limits, invalid artifacts and failed tools leave no partial rows', async () => {
  const store = await testStore();
  let t = await store.createTask('scout', 'Root');
  await assert.rejects(async () => await store.transaction(async () => await store.createTask('maker', 'Bad attachment', {
    parentId: t.id,
    artifactIds: ['missing']
  })), /Artifact not found/);
  assert.equal((await store.tasks()).length, 1);
  await assert.rejects(async () => await store.createTask('scout', 'Self handoff', {
    parentId: t.id
  }), /another bot/);
  for (const id of ['maker', 'reviewer', 'scout']) t = await store.createTask(id, 'Forward', {
    parentId: t.id
  });
  await assert.rejects(async () => await store.createTask('maker', 'Too deep', {
    parentId: t.id
  }), /maximum depth/);
  for (const name of ['../secret', '/etc/passwd', 'a/thing', '<script>.html']) await assert.rejects(async () => await store.saveArtifact({
    name,
    content: 'x'
  }), /filename/);
  await store.close();
});
test('task submissions deduplicate by request ID', async () => {
  const store = await testStore();
  const t = await store.transaction(async () => await store.createTask('scout', 'One task', {
    requestId: 'same'
  }));
  const again = await store.transaction(async () => await store.createTask('scout', 'One task', {
    requestId: 'same'
  }));
  assert.equal(t.id, again.id);
  assert.equal((await store.chats('scout')).length, 1);
  await store.close();
});
test('delivered action drains through takeover; queued action never executes', async () => {
  const s = new Session(600);
  s.status = 'ready';
  s.control('agent');
  const result = s.command({
    action: 'left_click',
    coordinate: [10, 10]
  }, 'agent', s.epoch);
  const delivered = s.next();
  s.control('human');
  assert.equal(s.public().draining, true);
  assert.throws(() => s.command({
    action: 'key',
    text: 'Return'
  }, 'human'), /flight/);
  s.ack(delivered.id, {
    text: 'OK'
  });
  await result;
  assert.equal(s.public().draining, false);
  s.control('agent');
  const cancelled = s.command({
    action: 'key',
    text: 'Return'
  }, 'agent', s.epoch);
  s.control('human');
  await assert.rejects(cancelled, /cancelled/);
  assert.equal(s.next(), null);
  s.stop();
});
test('agent uses persisted chat context and dispatches team tools; pause fences late model output', async () => {
  let state = {
      mode: 'agent',
      epoch: 1,
      stopped: false,
      prompt: 'Continue',
      history: [{
        kind: 'user',
        content: 'Remember the orange brief'
      }],
      attachments: []
    },
    calls = 0,
    tools = [];
  const common = {
    getState: async () => state,
    action: async () => ({
      jpeg: 'YWJj'
    }),
    event: async () => {},
    tool: async input => {
      tools.push(input);
      return {
        id: 'artifact'
      };
    }
  };
  const result = await runAgent({
    ...common,
    modelRequest: async messages => {
      assert.ok(JSON.stringify(messages).includes('orange brief'));
      if (calls++ === 0) return {
        content: [{
          type: 'tool_use',
          id: 'save',
          name: 'save_artifact',
          input: {
            name: 'note.md',
            content: 'hello'
          }
        }]
      };
      return {
        stop_reason: 'end_turn',
        content: [{
          type: 'text',
          text: 'Saved'
        }]
      };
    }
  });
  assert.equal(result, 'Saved');
  assert.equal(tools[0].name, 'save_artifact');
  tools = [];
  await runAgent({
    ...common,
    modelRequest: async () => {
      state = {
        ...state,
        mode: 'human',
        epoch: 2
      };
      return {
        content: [{
          type: 'tool_use',
          id: 'late',
          name: 'handoff',
          input: {}
        }]
      };
    }
  });
  assert.equal(tools.length, 0);
});

test('a fresh message wakes a paused bot without replaying interrupted or waiting work', async () => {
  const {store,lab,dispatches}=await setup();
  try {
    const {s,task:active}=await running(lab,store,'scout','Old active request');
    const waiting=await lab.submit('scout','Old waiting request',{requestId:'waiting-before-takeover'});
    const oldEpoch=s.epoch;
    await lab.pause('scout');
    const replacement=await lab.submit('scout','Please do this instead',{requestId:'fresh-after-takeover'});
    assert.equal((await store.bot('scout')).paused,false);
    assert.equal((await store.task(active.id)).status,'interrupted');
    assert.equal((await store.task(waiting.id)).status,'cancelled');
    assert.equal((await store.task(waiting.id)).supersededByTaskId,replacement.id);
    assert.ok((await store.chats('scout')).some(c=>c.taskId===waiting.id&&c.content==='Old waiting request'));
    await lab.tick();
    assert.equal((await store.task(replacement.id)).status,'dispatching');
    assert.deepEqual(dispatches.filter(d=>d[0]==='run-bot').map(d=>d[1]),[active.id,replacement.id]);
    await assert.rejects(lab.authorizeTask(s,active.id,oldEpoch),/no longer controls/);
  } finally {await lab.close();await store.close();}
});

test('replayed submissions do not undo a later pause or cancel newer queued work', async () => {
  const {store,lab}=await setup();
  try {
    const original=await lab.submit('scout','Original request',{requestId:'original-request'});
    await lab.pause('scout');
    const fresh=await lab.submit('scout','Fresh request',{requestId:'fresh-request'});
    const newer=await lab.submit('scout','Next request',{requestId:'next-request'});
    await lab.pause('scout');
    const before=await store.tasks('scout'),chats=await store.chats('scout');
    const replayed=await lab.submit('scout','Original request',{requestId:'original-request'});
    assert.equal(replayed.id,original.id);
    assert.equal(replayed.status,'cancelled');
    assert.equal((await store.bot('scout')).paused,true);
    assert.equal((await store.task(fresh.id)).status,'queued');
    assert.equal((await store.task(newer.id)).status,'queued');
    assert.deepEqual(await store.tasks('scout'),before);
    assert.deepEqual(await store.chats('scout'),chats);
    await assert.rejects(lab.submit('maker','Wrong bot',{requestId:'original-request'}),/another task context/);
    assert.equal((await store.tasks('maker')).length,0);
  } finally {await lab.close();await store.close();}
});

test('invalid replacement messages roll back cancellations, and a valid message can replace a full paused queue', async () => {
  const {store,lab}=await setup();
  try {
    for(let i=0;i<8;i++)await lab.submit('scout',`Queued request ${i}`);
    await lab.pause('scout');
    const before=await store.tasks('scout'),chats=await store.chats('scout');
    await assert.rejects(lab.submit('scout','   ',{requestId:'invalid-text'}),/Task must contain/);
    await assert.rejects(lab.submit('scout','Invalid attachment',{artifactIds:['missing'],requestId:'invalid-attachment'}),/Artifact not found/);
    assert.equal((await store.bot('scout')).paused,true);
    assert.deepEqual(await store.tasks('scout'),before);
    assert.deepEqual(await store.chats('scout'),chats);
    const replacement=await lab.submit('scout','New request',{requestId:'valid-replacement'});
    assert.equal((await store.bot('scout')).paused,false);
    assert.equal((await store.tasks('scout')).filter(t=>t.status==='cancelled').length,8);
    assert.deepEqual((await store.tasks('scout')).filter(t=>t.status==='queued').map(t=>t.id),[replacement.id]);
  } finally {await lab.close();await store.close();}
});

test('handoffs preserve a paused recipient and request IDs cannot cross handoff contexts', async () => {
  const {store,lab}=await setup();
  try {
    const {s,task}=await running(lab,store,'scout','Delegate to Maker');
    const old=await lab.submit('maker','Existing waiting request');
    await lab.pause('maker');
    const child=await taskTool(lab,store,{taskId:task.id,epoch:s.epoch,callId:'handoff-paused',name:'handoff',args:{botId:'maker',prompt:'Review later'}});
    await lab.tick();
    assert.equal((await store.bot('maker')).paused,true);
    assert.equal((await store.task(old.id)).status,'queued');
    assert.equal((await store.task(child.taskId)).status,'queued');
    const requested=await store.createTask('maker','Handoff with request ID',{parentId:task.id,requestId:'handoff-context'});
    await assert.rejects(lab.submit('maker','Replay as a user message',{requestId:'handoff-context'}),/another task context/);
    assert.equal((await store.bot('maker')).paused,true);
    const anotherParent=await store.createTask('reviewer','Another root');
    await assert.rejects(store.createTask('maker','Other handoff',{parentId:anotherParent.id,requestId:'handoff-context'}),/another task context/);
    assert.equal((await store.task(requested.id)).parentId,task.id);
  } finally {await lab.close();await store.close();}
});

test('a new message waits for an already-delivered action to drain after takeover', async () => {
  const {store,lab}=await setup();
  try {
    const {s,task}=await running(lab,store,'scout','Old browser action');
    const action=s.command({action:'left_click',coordinate:[10,10]},'agent',s.epoch);
    const delivered=s.next();
    await lab.pause('scout');
    const fresh=await lab.submit('scout','Start new work',{requestId:'after-delivered-click'});
    await lab.pump('scout');
    assert.equal((await store.task(task.id)).status,'interrupted');
    assert.equal((await store.task(fresh.id)).status,'queued');
    assert.equal(s.pending.size,1);
    s.ack(delivered.id,{text:'Finished'});await action;
    await lab.pump('scout');
    assert.equal((await store.task(fresh.id)).status,'dispatching');
    assert.equal(s.activeTaskId,null);
  } finally {await lab.close();await store.close();}
});
