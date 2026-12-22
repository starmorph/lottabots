import test from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './helpers/model-database.ts';
import { Lab } from '../src/lab.ts';
import { guestAgent } from '../src/sandbox-agent/guest.ts';
import { agentServices } from '../src/sandbox-agent/services.ts';
import { AgentRpcPeer } from '../src/sandbox-agent/peer.ts';
import type { AgentOptions } from '../shared/contracts/model.ts';

/** Exercise the public worker context, not a hand-written AgentState fixture.
 * The actual Session.public DTO intentionally omits private lifecycle fields. */
test('guest continues from start_computer through the actual worker context to screenshot and next model', async (t) => {
  const store = await testStore(t);
  store.defaultModel = { provider: 'openai', model: 'test-model' };
  const lab = await Lab.open(
    store,
    {
      modelProvider: 'openai',
      model: 'test-model',
      port: 0,
      bridgeSecret: 'fixture',
      agentConfigured: true,
      publicUrl: 'https://example.test',
      seconds: 900,
    },
    { dispatch: async () => 'fixture-workflow', terminate: async () => {} },
  );
  t.after(() => lab.close());
  const task = await lab.submit('scout', 'Open the computer and inspect it');
  await lab.pump('scout');
  const claimed = await store.task(task.id);
  assert.ok(claimed.attemptId);
  const identity = { attemptId: claimed.attemptId, executionId: 'fixture-agent' };
  await lab.claimRun(task.id, {
    ...identity,
    modelConfiguration: { provider: 'openai', model: 'test-model', protocolVersion: 1 },
  });
  const operations: string[] = [];
  const checkpoints: number[] = [];
  let models = 0,
    starts = 0,
    observations = 0;
  const options: AgentOptions = {
    getState: () => lab.taskContext(task.id, identity),
    event: async () => {},
    tool: async () => assert.fail('Unexpected backend tool'),
    startComputer: async ({ callId, reason }) => {
      starts++;
      await lab.requestComputer(task.id, { ...identity, callId, reason });
      const desktop = lab.desktop('scout');
      assert.ok(desktop);
      assert.equal(Object.hasOwn(desktop.public(), 'stopped'), false);
      lab.ready(desktop, Buffer.from('fixture screenshot'));
      return { ready: true };
    },
    action: async (action) => {
      assert.deepEqual(action, { action: 'screenshot' });
      observations++;
      return { jpeg: Buffer.from('fixture screenshot').toString('base64') };
    },
    modelRequest: async (messages, state) => {
      models++;
      if (models === 1) {
        assert.equal(state.desktop, null);
        return {
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'computer-start',
              name: 'start_computer',
              input: { reason: 'Inspect the desktop' },
            },
          ],
        };
      }
      assert.equal(models, 2);
      assert.equal(state.desktop?.status, 'ready');
      assert.equal(state.desktop?.stopped, false);
      assert.ok(
        messages.some((message) => message.content.some((block) => block.type === 'image')),
      );
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Desktop inspected' }] };
    },
    recovery: {
      deliveryVersion: 2,
      load: async () => null,
      checkpoint: async (value) => {
        checkpoints.push(value.turn);
      },
      run: async (_key, _input, fn) => {
        operations.push(_key);
        return fn();
      },
    },
  };
  const services = agentServices(options);
  const guest = guestAgent(async (frame) => {
    host.accept(frame);
  });
  const host = new AgentRpcPeer({
    send: async (frame) => {
      guest.accept(frame);
    },
    handle: (method, value) => services.handle(host, method, value),
    encodeError: services.encodeError,
  });
  try {
    const result = await host.request('run', { durable: true });
    assert.equal(result, 'Desktop inspected');
    assert.equal(starts, 1);
    assert.equal(observations, 1);
    assert.equal(models, 2);
    assert.deepEqual(checkpoints, [0, 1]);
    assert.deepEqual(operations, ['model:0', 'tool:0:0', 'observation:1', 'model:1']);
  } finally {
    host.fail();
    guest.fail();
  }
});
