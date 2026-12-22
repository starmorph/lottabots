import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { testStore } from './helpers/model-database.ts';
import { Lab } from '../src/lab.ts';
import { botVault } from '../src/vault/runtime.ts';
import { guestAgent } from '../src/sandbox-agent/guest.ts';
import { agentServices } from '../src/sandbox-agent/services.ts';
import { AgentRpcPeer } from '../src/sandbox-agent/peer.ts';
import { record } from '../shared/contracts/validation.ts';
import { toolResult } from '../shared/contracts/agent-values.ts';
import type { AgentOptions, ToolRequest } from '../shared/contracts/model.ts';

/** The real guest loop crosses JSON RPC into the public runtime and gateway vault.
 * Only the encryption provider is synthetic; no account secret or Render call is used. */
test('sandbox guest vault tools retain metadata-only replies and current runtime fences', async (t) => {
  const store = await testStore(t);
  store.defaultModel = { provider: 'openai', model: 'test-model' };
  const canary = 'SYNTHETIC_VAULT_VALUE_NEVER_SENT_TO_GUEST';
  let decryptions = 0;
  const lab = await Lab.open(
    store,
    {
      modelProvider: 'openai', model: 'test-model', port: 0, bridgeSecret: 'fixture',
      agentConfigured: true, publicUrl: 'https://example.test', seconds: 900,
    },
    {
      dispatch: async () => 'fixture-workflow', terminate: async () => {},
      vaultCipher: {
        seal: async (value) => 'vault:v1:' + createHash('sha256').update(value).digest('hex'),
        open: async () => { decryptions++; throw Error('Metadata tools must not decrypt'); },
      },
    },
  );
  t.after(() => lab.close());
  const vault = botVault(lab);
  const saved = await vault.request('scout', { name: 'Saved fixture', purpose: 'Metadata check', kind: 'text' }, 'saved');
  await vault.save('scout', saved.id, canary);
  const other = await vault.request('maker', { name: 'Other bot fixture', purpose: 'Isolation check', kind: 'text' }, 'other');
  await vault.save('maker', other.id, canary);
  const task = await lab.submit('scout', 'Request a secret, inspect metadata, then dismiss the request');
  await lab.pump('scout');
  const pending = await store.task(task.id);
  assert.ok(pending.attemptId);
  const identity = { attemptId: pending.attemptId, executionId: 'vault-guest' };
  await lab.claimRun(task.id, identity);
  await lab.requestWorkspace(task.id, { ...identity, callId: 'agent-workspace', reason: 'Run the agent' }, false, true);
  const workspace = lab.desktop('scout');
  assert.ok(workspace);
  workspace.workspaceReady = true;
  const beforeInvalid = await vault.state('scout');
  const invalidScope = await lab.taskTool(task.id, {
    ...identity, epoch: (await store.task(task.id)).desktopEpoch ?? 0,
    name: 'request_secret', callId: 'invalid-http-scope',
    args: { name: 'Invalid HTTP scope', purpose: 'Validation check', kind: 'http-header',
      domain: 'api.render.com', header: 'Authorization', scheme: 'bearer', methods: ['GET'], paths: ['/*'] },
  });
  assert.equal(record(invalidScope).isError, true);
  assert.equal(record(record(invalidScope).error).code, 'invalid_credential');
  assert.deepEqual(await vault.state('scout'), beforeInvalid);
  const wire: string[] = [];
  const tools: string[] = [];
  let requestedID = '';
  let models = 0;
  const options: AgentOptions = {
    getState: () => lab.taskContext(task.id, identity),
    event: async () => {},
    action: async () => assert.fail('Unexpected computer action'),
    tool: async (input) => {
      tools.push(input.name);
      const result = await lab.taskTool(task.id, { ...input, ...identity });
      if (input.name === 'request_secret') requestedID = String(record(result).id);
      if (input.name === 'list_secrets') {
        const list = record(result);
        assert.ok(Array.isArray(list.secrets));
        assert.deepEqual(list.secrets.map((secret) => record(secret).id), [saved.id]);
        assert.ok(Array.isArray(list.requests));
        assert.deepEqual(list.requests.map((request) => record(request).id), [requestedID]);
      }
      return toolResult(result);
    },
    modelRequest: async (messages) => {
      assert.ok(!JSON.stringify(messages).includes(canary));
      models++;
      if (models === 4) return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Metadata checked and request dismissed.' }] };
      const call = models === 1
        ? { name: 'request_secret', input: { name: 'New fixture', purpose: 'A secure form', kind: 'text' } }
        : models === 2
          ? { name: 'list_secrets', input: {} }
          : { name: 'manage_secret', input: { id: requestedID, action: 'cancel' } };
      return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `vault-${models}`, ...call }] };
    },
  };
  const services = agentServices(options);
  const serialized = (frame: unknown): unknown => {
    const json = JSON.stringify(frame);
    wire.push(json);
    return JSON.parse(json) as unknown;
  };
  const guest = guestAgent(async (frame) => host.accept(serialized(frame)));
  const host = new AgentRpcPeer({
    send: async (frame) => guest.accept(serialized(frame)),
    handle: (method, input) => services.handle(host, method, input),
    encodeError: services.encodeError,
  });
  t.after(() => { host.fail(); guest.fail(); });
  assert.equal(await host.request('run', { durable: false }), 'Metadata checked and request dismissed.');
  assert.deepEqual(tools, ['request_secret', 'list_secrets', 'manage_secret']);
  assert.equal(models, 4);
  assert.equal((await vault.state('scout')).requests.find((request) => request.id === requestedID)?.status, 'cancelled');
  assert.equal(decryptions, 0);
  assert.ok(!wire.join('\n').includes(canary));
  assert.ok(!wire.join('\n').includes('ciphertext'));
  assert.ok(!wire.join('\n').includes(other.id));

  const current = await store.task(task.id);
  const lateCall = (name: string, args: Record<string, unknown>, epoch = current.desktopEpoch ?? 0) =>
    guest.request('tool', { name, args, epoch, callId: `late-${name}` } satisfies ToolRequest);
  const original = await vault.state('scout');
  const staleEpoch = (current.desktopEpoch ?? 0) + 1;
  for (const [name, args] of [
    ['request_secret', { name: 'Stale fixture', purpose: 'Must not create', kind: 'text' }],
    ['list_secrets', {}],
    ['manage_secret', { id: saved.id, action: 'delete' }],
  ] as const) {
    await assert.rejects(lateCall(name, args, staleEpoch), (error) => {
      assert.match(String(services.unwrap(error)), /control changed/);
      return true;
    });
  }
  await store.saveTask({ ...current, status: 'interrupted' });
  await assert.rejects(lateCall('manage_secret', { id: saved.id, action: 'delete' }));
  assert.deepEqual(await vault.state('scout'), original);
  await lab.stop(workspace, false);
  const replacement = await lab.start('scout', undefined, false);
  assert.notEqual(replacement.id, workspace.id);
  assert.deepEqual(await vault.state('scout'), original);
  assert.equal(decryptions, 0);
  assert.ok(!wire.join('\n').includes(canary));
});
