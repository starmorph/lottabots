import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { workerRecovery } from '../src/recovery/worker.ts';
import { ModelRequestError } from '../src/providers/model-failure.ts';
import { relay } from '../src/worker-relay.ts';
import { record } from '../shared/contracts/validation.ts';
import type { Checkpoint } from '../shared/contracts/model.ts';

type Phase = 'load' | 'begin' | 'complete' | 'checkpoint';
type Failure = 'network' | 'timeout' | 'invalid_response' | number;
const checkpoint: Checkpoint = { turn: 1, messages: [], attachmentsLoaded: true };
const env = { RELAY_URL: 'https://relay.example', BRIDGE_SECRET: 'fixture-secret' };

function fixture({
  phase,
  failure = 'network',
  failures = 1,
  version = 2,
}: {
  phase: Phase;
  failure?: Failure;
  failures?: number;
  version?: number;
}) {
  const requests: { op: string; input: Record<string, unknown>; body: string }[] = [];
  let revision = 0,
    failed = 0,
    executions = 0,
    begins = 0,
    completions = 0,
    checkpoints = 0;
  const receipts = new Map<string, { completed: boolean; result?: unknown; deliveryId?: string }>();
  const checkpointsByRevision = new Map<number, number>();
  const request: typeof globalThis.fetch = async (url, init) => {
    assert.equal(typeof url, 'string');
    assert.equal(typeof init?.body, 'string');
    if (typeof url !== 'string' || typeof init?.body !== 'string') throw Error('Invalid request');
    const input = record(JSON.parse(init.body));
    const op = new URL(url).pathname.split('/').at(-1);
    assert.ok(op);
    requests.push({ op, input, body: init.body });
    const fail = input.phase === phase && failed++ < failures;
    // A permanent rejection must happen before a mutation reaches the receiver.
    if (fail && typeof failure === 'number')
      return Response.json({ error: 'Unavailable' }, { status: failure });
    let result: Record<string, unknown>;
    if (input.phase === 'load')
      result = { revision, ...(version === 2 ? { deliveryVersion: 2 } : {}) };
    else if (input.phase === 'begin') {
      assert.equal(typeof input.key, 'string');
      const key = String(input.key);
      const prior = receipts.get(key);
      if (op === 'recovery-v2') {
        assert.equal(typeof input.deliveryId, 'string');
        if (typeof input.deliveryId !== 'string') throw Error('Missing delivery ID');
        assert.match(input.deliveryId, /^[a-f0-9-]{36}$/);
        if (prior && !prior.completed && prior.deliveryId !== input.deliveryId)
          return Response.json(
            { error: 'Operation already pending for a different invocation' },
            { status: 409 },
          );
      }
      if (!prior) {
        receipts.set(key, {
          completed: false,
          ...(typeof input.deliveryId === 'string' ? { deliveryId: input.deliveryId } : {}),
        });
        begins++;
      }
      result = { ...receipts.get(key) };
    } else if (input.phase === 'complete') {
      const receipt = receipts.get(String(input.key));
      assert.ok(receipt);
      if (op === 'recovery-v2') assert.equal(input.deliveryId, receipt.deliveryId);
      if (!receipt.completed) {
        receipt.completed = true;
        receipt.result = input.result;
        completions++;
      } else assert.deepEqual(input.result, receipt.result);
      result = { ok: true };
    } else if (input.phase === 'checkpoint') {
      assert.equal(typeof input.revision, 'number');
      if (typeof input.revision !== 'number') throw Error('Missing revision');
      const committed = checkpointsByRevision.get(input.revision);
      if (committed !== undefined) result = { revision: committed };
      else {
        assert.equal(input.revision, revision);
        checkpointsByRevision.set(input.revision, ++revision);
        checkpoints++;
        result = { revision };
      }
    } else throw Error('Unexpected recovery phase');
    if (fail) {
      if (failure === 'timeout') throw new DOMException('lost acknowledgement', 'TimeoutError');
      if (failure === 'invalid_response') return new Response('{');
      throw new TypeError('lost acknowledgement');
    }
    return Response.json(result);
  };
  const taskId = randomUUID();
  const recovery = workerRecovery(
    (op, input) => relay(`tasks/${taskId}`, op, input, undefined, { env, request }),
    { wait: async () => {} },
  );
  return {
    recovery,
    requests,
    execute: async () => {
      executions++;
      return { text: 'confirmed result' };
    },
    state: () => ({ revision, executions, begins, completions, checkpoints }),
    phaseRequests: (value: Phase) => requests.filter(({ input }) => input.phase === value),
  };
}

for (const phase of ['begin', 'complete'] as const) {
  for (const key of ['model:3', 'tool:3:0']) {
    void test(`v2 lost ${phase} acknowledgement does not repeat ${key} execution`, async () => {
      const f = fixture({ phase });
      await f.recovery.load();
      assert.deepEqual(await f.recovery.run(key, { prompt: 'test' }, f.execute), {
        text: 'confirmed result',
      });
      assert.deepEqual(f.state(), {
        revision: 0,
        executions: 1,
        begins: 1,
        completions: 1,
        checkpoints: 0,
      });
      const retried = f.phaseRequests(phase);
      assert.equal(retried.length, 2);
      assert.equal(retried[0]?.body, retried[1]?.body);
      assert.ok(
        f.requests
          .filter(({ input }) => input.phase !== 'load')
          .every(({ op }) => op === 'recovery-v2'),
      );
    });
  }
}

void test('checkpoint acknowledgement retry retains revision and advances local revision only once', async () => {
  const f = fixture({ phase: 'checkpoint', failure: 'invalid_response' });
  await f.recovery.load();
  await f.recovery.checkpoint(checkpoint);
  await f.recovery.checkpoint({ ...checkpoint, turn: 2 });
  const requests = f.phaseRequests('checkpoint');
  assert.deepEqual(
    requests.map(({ input }) => input.revision),
    [0, 0, 1],
  );
  assert.equal(requests[0]?.body, requests[1]?.body);
  assert.deepEqual(f.state(), {
    revision: 2,
    executions: 0,
    begins: 0,
    completions: 0,
    checkpoints: 2,
  });
});

for (const failure of [
  'network',
  'timeout',
  'invalid_response',
  408,
  429,
  502,
  503,
  504,
] as const) {
  void test(`read-only recovery load retries ${failure} safely before capability negotiation`, async () => {
    const f = fixture({ phase: 'load', failure });
    assert.equal(await f.recovery.load(), null);
    const requests = f.phaseRequests('load');
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.body, requests[1]?.body);
    assert.ok(requests.every(({ op }) => op === 'recovery'));
  });
}

for (const phase of ['load', 'begin', 'complete', 'checkpoint'] as const) {
  void test(`recovery ${phase} transient retries stop after three attempts`, async () => {
    const f = fixture({ phase, failure: 503, failures: 99 });
    if (phase !== 'load') await f.recovery.load();
    await assert.rejects(
      phase === 'load'
        ? f.recovery.load()
        : phase === 'checkpoint'
          ? f.recovery.checkpoint(checkpoint)
          : f.recovery.run('model:3', {}, f.execute),
    );
    assert.equal(f.phaseRequests(phase).length, 3);
    assert.equal(f.state().executions, phase === 'complete' ? 1 : 0);
  });
}

for (const status of [403, 404]) {
  for (const phase of ['load', 'begin', 'complete', 'checkpoint'] as const) {
    void test(`recovery ${phase} HTTP ${status} stops without legacy fallback`, async () => {
      const f = fixture({ phase, failure: status, failures: 99 });
      if (phase !== 'load') await f.recovery.load();
      await assert.rejects(
        phase === 'load'
          ? f.recovery.load()
          : phase === 'checkpoint'
            ? f.recovery.checkpoint(checkpoint)
            : f.recovery.run('model:3', {}, f.execute),
      );
      assert.equal(f.phaseRequests(phase).length, 1);
      assert.ok(
        f.requests.every(
          ({ op, input }) => op === (input.phase === 'load' ? 'recovery' : 'recovery-v2'),
        ),
      );
      assert.equal(f.state().executions, phase === 'complete' ? 1 : 0);
    });
  }
}

for (const phase of ['begin', 'complete', 'checkpoint'] as const) {
  void test(`legacy ${phase} mutation is never retried after response loss`, async () => {
    const f = fixture({ phase, version: 1 });
    await f.recovery.load();
    await assert.rejects(
      phase === 'checkpoint'
        ? f.recovery.checkpoint(checkpoint)
        : f.recovery.run('tool:3:0', {}, f.execute),
    );
    assert.equal(f.phaseRequests(phase).length, 1);
    assert.ok(f.requests.every(({ op }) => op === 'recovery'));
    assert.equal(f.state().executions, phase === 'complete' ? 1 : 0);
  });
}

void test('an executor rejection never retries execution or sends a completion', async () => {
  const f = fixture({ phase: 'load', failures: 0 });
  await f.recovery.load();
  let executions = 0;
  await assert.rejects(
    f.recovery.run('tool:3:0', {}, async () => {
      executions++;
      throw Error('execution uncertain');
    }),
  );
  assert.equal(executions, 1);
  assert.equal(f.phaseRequests('begin').length, 1);
  assert.equal(f.phaseRequests('complete').length, 0);
});

for (const failure of [
  'network',
  'timeout',
  'invalid_response',
  408,
  429,
  502,
  503,
  504,
] as const) {
  void test(`v2 completion retries ${failure} without regenerating a result`, async () => {
    const f = fixture({ phase: 'complete', failure });
    await f.recovery.load();
    assert.deepEqual(await f.recovery.run('model:3', {}, f.execute), { text: 'confirmed result' });
    assert.equal(f.state().executions, 1);
    assert.equal(f.state().completions, 1);
    const requests = f.phaseRequests('complete');
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.body, requests[1]?.body);
  });
}

void test('a structured model failure survives recovery unchanged without regenerating or completing', async () => {
  const f = fixture({ phase: 'load', failures: 0 });
  await f.recovery.load();
  const failure = new ModelRequestError('stream', { provider: 'openai' });
  let executions = 0;
  await assert.rejects(
    f.recovery.run('model:3', {}, async () => {
      executions++;
      throw failure;
    }),
    (error: unknown) => error === failure,
  );
  assert.equal(executions, 1);
  assert.equal(f.phaseRequests('begin').length, 1);
  assert.equal(f.phaseRequests('complete').length, 0);
});

void test('a new invocation cannot rerun a pending operation after its executor failed', async () => {
  const f = fixture({ phase: 'load', failures: 0 });
  await f.recovery.load();
  let executions = 0;
  const execute = async () => {
    executions++;
    throw Error('Uncertain external effect');
  };
  await assert.rejects(f.recovery.run('tool:3:0', {}, execute));
  await assert.rejects(f.recovery.run('tool:3:0', {}, execute));
  assert.equal(executions, 1);
  const begins = f.phaseRequests('begin');
  assert.equal(begins.length, 2);
  assert.equal(typeof begins[0]?.input.deliveryId, 'string');
  assert.notEqual(begins[0]?.input.deliveryId, begins[1]?.input.deliveryId);
  assert.equal(f.phaseRequests('complete').length, 0);
});

void test('concurrent invocations for the same operation cannot both run an executor', async () => {
  const f = fixture({ phase: 'load', failures: 0 });
  await f.recovery.load();
  let start: () => void = () => {},
    release: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let executions = 0;
  const first = f.recovery.run('tool:3:0', {}, async () => {
    executions++;
    start();
    await released;
    return { text: 'done' };
  });
  await started;
  try {
    await assert.rejects(
      f.recovery.run('tool:3:0', {}, async () => {
        executions++;
        return { text: 'duplicated' };
      }),
    );
  } finally {
    release();
  }
  assert.deepEqual(await first, { text: 'done' });
  assert.equal(executions, 1);
  const begins = f.phaseRequests('begin');
  assert.notEqual(begins[0]?.input.deliveryId, begins[1]?.input.deliveryId);
  assert.equal(f.phaseRequests('complete')[0]?.input.deliveryId, begins[0]?.input.deliveryId);
});
