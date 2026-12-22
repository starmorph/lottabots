import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentRpcPeer, RpcRemoteError } from '../src/sandbox-agent/peer.ts';
import {
  AGENT_RPC_MAX_BYTES,
  parseAgentRpcFrame,
  type AgentRpcFrame,
} from '../shared/contracts/agent-rpc.ts';

const request = (id = 1): AgentRpcFrame => ({
  version: 1,
  type: 'request',
  id,
  method: 'effect',
  params: null,
});

test('agent bridge supports nested recovery and streaming callbacks without deadlock', async () => {
  const events: string[] = [];
  let host: AgentRpcPeer;
  const guest = new AgentRpcPeer({
    send: async (frame) => host.accept(frame),
    handle: async (method) => {
      events.push(method);
      if (method === 'execute') return guest.request('model', { turn: 0 });
      if (method === 'delta') return null;
      throw new Error('unsupported method');
    },
  });
  host = new AgentRpcPeer({
    send: async (frame) => guest.accept(frame),
    handle: async (method) => {
      events.push(method);
      if (method === 'recover') {
        const result = await host.request('execute', null);
        events.push('receipt');
        return result;
      }
      if (method === 'model') {
        await host.request('delta', 'hello');
        return { text: 'hello', finished: true };
      }
      throw new Error('unsupported method');
    },
  });
  assert.deepEqual(await guest.request('recover', { key: 'model:0' }), {
    text: 'hello',
    finished: true,
  });
  assert.deepEqual(events, ['recover', 'execute', 'model', 'delta', 'receipt']);
  host.fail();
  guest.fail();
});

test('lost sends fail pending work without repeating an external effect', async () => {
  let effects = 0;
  let sends = 0;
  let host: AgentRpcPeer;
  const guest = new AgentRpcPeer({
    send: async (frame) => {
      sends++;
      host.accept(frame);
      throw new Error('transport lost');
    },
    handle: async () => null,
  });
  host = new AgentRpcPeer({
    send: async (frame) => guest.accept(frame),
    handle: async () => {
      effects++;
      await sleep(10);
      return 'done';
    },
  });
  await assert.rejects(guest.request('effect'), /transport lost/);
  await assert.rejects(guest.request('effect'), /transport lost/);
  await sleep(20);
  assert.equal(effects, 1);
  assert.equal(sends, 1);
  host.fail();
});

test('duplicate requests and replies close the channel without rerunning work', async () => {
  let effects = 0;
  const peer = new AgentRpcPeer({
    send: async () => {},
    handle: async () => {
      effects++;
      return null;
    },
  });
  peer.accept(request());
  assert.throws(() => peer.accept(request()), /repeated or out of order/);
  await assert.rejects(peer.request('effect'), /repeated or out of order/);
  assert.equal(effects, 1);
  const second = new AgentRpcPeer({ send: async () => {}, handle: async () => null });
  const result = second.request('observe');
  second.accept({ version: 1, type: 'reply', id: 1, ok: true, value: 'done' });
  assert.equal(await result, 'done');
  assert.throws(
    () => second.accept({ version: 1, type: 'reply', id: 1, ok: true, value: 'done' }),
    /Unknown or repeated/,
  );
});

test('fault roundtrip preserves host identity and model kind without serializing errors', async () => {
  const frames: AgentRpcFrame[] = [];
  let host: AgentRpcPeer;
  const guest = new AgentRpcPeer({
    send: async (frame) => host.accept(frame),
    handle: async () => guest.request('model'),
  });
  host = new AgentRpcPeer({
    send: async (frame) => {
      frames.push(frame);
      guest.accept(frame);
    },
    handle: async () => {
      throw new Error('secret-provider-token');
    },
    encodeError: (error) =>
      error instanceof RpcRemoteError
        ? error.fault
        : { id: 'host-fault-1', kind: 'http', httpStatus: 429, message: 'Provider unavailable' },
  });
  await assert.rejects(host.request('execute'), (error: unknown) => {
    assert.ok(error instanceof RpcRemoteError);
    assert.deepEqual(error.fault, {
      id: 'host-fault-1',
      kind: 'http',
      httpStatus: 429,
      message: 'Provider unavailable',
    });
    return true;
  });
  assert.doesNotMatch(JSON.stringify(frames), /secret-provider-token/);
  host.fail();
  guest.fail();
});

test('default fault sanitizer sends neither raw errors nor malformed custom faults', async () => {
  for (const encodeError of [undefined, () => ({ message: '', id: 'secret token' })]) {
    const frames: AgentRpcFrame[] = [];
    const peer = new AgentRpcPeer({
      send: async (frame) => {
        frames.push(frame);
      },
      handle: async () => {
        throw new Error('secret-token');
      },
      encodeError,
    });
    peer.accept(request());
    await sleep(0);
    assert.deepEqual(frames, [
      {
        version: 1,
        type: 'reply',
        id: 1,
        ok: false,
        fault: { message: 'Agent bridge request failed' },
      },
    ]);
    peer.fail();
  }
});

test('timeouts and pending bounds close all pending operations', async () => {
  const peer = new AgentRpcPeer({
    send: async () => {},
    handle: async () => null,
    timeoutMs: 5,
  });
  const timedOut = assert.rejects(peer.request('effect'), /timed out; execution was not retried/);
  await sleep(10);
  await timedOut;
  await assert.rejects(peer.request('effect'), /timed out/);
  const bounded = new AgentRpcPeer({
    send: async () => {},
    handle: async () => null,
    maxPending: 1,
  });
  const first = bounded.request('one');
  const second = bounded.request('two');
  await Promise.all([
    assert.rejects(first, /pending limit/),
    assert.rejects(second, /pending limit/),
  ]);
});

test('wire validation rejects extra fields, invalid kinds, oversized data and non-JSON values', () => {
  for (const frame of [
    { ...request(), version: 2 },
    { ...request(), id: 0 },
    { ...request(), method: '../escape' },
    { ...request(), authorization: 'secret' },
    { ...request(), params: () => {} },
    { ...request(), params: 'x'.repeat(AGENT_RPC_MAX_BYTES) },
    { version: 1, type: 'reply', id: 1, ok: false, fault: { message: 'x', stack: 'secret' } },
    { version: 1, type: 'reply', id: 1, ok: false, fault: { message: 'x', httpStatus: 999 } },
  ])
    assert.throws(() => parseAgentRpcFrame(frame), /Invalid agent bridge/);
  const peer = new AgentRpcPeer({ send: async () => {}, handle: async () => null });
  assert.throws(() => peer.accept(request(2)), /out of order/);
});
