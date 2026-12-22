import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentOptions, ModelResult } from '../shared/contracts/model.ts';
import { agentServices } from '../src/sandbox-agent/services.ts';
import { AgentRpcPeer, RpcRemoteError } from '../src/sandbox-agent/peer.ts';
import { record } from '../shared/contracts/validation.ts';
import { parseAgentRpcFault } from '../shared/contracts/agent-rpc.ts';
import { ModelRequestError } from '../src/providers/model-failure.ts';
import { modelResult } from '../shared/contracts/agent-values.ts';
import { taskReplayKey } from '../src/sandbox-agent/replay.ts';

const answer: ModelResult = { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' };
const usage = {
  provider: 'openai',
  model: 'gpt-6.1-sol',
  known: true,
  inputTokens: 2,
  outputTokens: 3,
  totalTokens: 5,
};
function fixture(overrides: Partial<AgentOptions> = {}, durable = true, replayKey?: string) {
  const events: { kind: string; metadata: Record<string, unknown> | undefined }[] = [];
  const callbacks: unknown[] = [];
  const options: AgentOptions = {
    getState: async () => ({ mode: 'agent', epoch: 1 }),
    event: async (kind, _text, metadata) => {
      events.push({ kind, metadata });
    },
    action: async () => ({}),
    tool: async () => ({}),
    modelRequest: async (_messages, _state, callback) => {
      await callback?.onUsage?.(usage);
      return answer;
    },
    ...(durable
      ? {
          recovery: {
            deliveryVersion: 2,
            load: async () => null,
            checkpoint: async () => {},
            run: async <T>(_key: string, _input: unknown, fn: () => Promise<T>) => fn(),
          },
        }
      : {}),
    ...overrides,
  };
  const services = agentServices(options, replayKey);
  let host: AgentRpcPeer;
  let operation: ((input: unknown) => Promise<unknown>) | undefined;
  const guest = new AgentRpcPeer({
    send: async (frame) => host.accept(frame),
    handle: async (method, value) => {
      if (method === 'operation' && operation) return operation(value);
      if (method === 'modelCallback') {
        callbacks.push(value);
        return null;
      }
      throw new Error('Unexpected callback');
    },
  });
  host = new AgentRpcPeer({
    send: async (frame) => guest.accept(frame),
    handle: (method, value) => services.handle(host, method, value),
    encodeError: services.encodeError,
  });
  return {
    events,
    callbacks,
    model: (maxOutputTokens?: number, messages: unknown[] = []) =>
      services.handle(host, 'model', {
        id: 'callback',
        messages: JSON.parse(JSON.stringify(messages)) as unknown,
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      }),
    event: (value: unknown) => services.handle(host, 'event', value),
    checkpoint: (value: unknown) => services.handle(host, 'checkpoint', JSON.parse(JSON.stringify(value)) as unknown),
    run: async (fn: () => Promise<unknown>, turn = 0) => {
      operation = fn;
      return services.handle(host, 'recover', { id: 'operation', key: `model:${turn}`, input: [] });
    },
    combined: async (fn: (input: unknown) => Promise<unknown>, input: unknown = [], turn = 0) => {
      operation = fn;
      return services.handle(host, 'recoverModelV1', {
        id: 'operation',
        key: `model:${turn}`,
        input,
      });
    },
    close: () => {
      host.fail();
      guest.fail();
    },
  };
}

test('guest replay cannot smuggle media, provider files, URLs or opaque metadata past the host', async () => {
  for (const replay of [
    { role: 'user', content: [{ type: 'image', source: { type: 'data', mimeType: 'image/png', value: 'a'.repeat(12_000_001) } }] },
    { role: 'assistant', content: [{ type: 'document', source: { type: 'file', value: 'file-other-task', provider: 'openai' } }] },
    { role: 'assistant', content: [{ type: 'image', source: { type: 'url', value: 'https://example.com/private' } }] },
    { role: 'assistant', content: 'x', metadata: { geminiParts: [{ fileData: { fileUri: 'gs://other/file' } }] } },
  ]) {
    let requests = 0, checkpoints = 0;
    const f = fixture({ modelRequest: async () => { requests++; return answer; }, recovery: {
      load: async () => null, run: async (_key, _input, fn) => fn(), checkpoint: async () => { checkpoints++; },
    } });
    const messages = [{ role: 'assistant', content: [{ type: 'text', text: 'Harmless envelope' }], modelMessages: [replay] }];
    try {
      await f.run(async () => { await assert.rejects(f.model(undefined, messages), /replay is unverified/); return null; });
      await assert.rejects(f.checkpoint({ turn: 1, attachmentsLoaded: true, messages }), /replay is unverified/);
      assert.equal(requests, 0); assert.equal(checkpoints, 0);
    } finally { f.close(); }
  }
});

test('host replay survives cold steps and wire timestamps but rejects mutation, other tasks and unsigned legacy data', async () => {
  const key = taskReplayKey('task-one', 'trusted-host-secret'.repeat(3));
  const source: ModelResult = { content: [{ type: 'text', text: 'Signed answer' }], stop_reason: 'end_turn', modelMessages: [{
    role: 'assistant', content: 'Signed answer', createdAt: new Date('2026-11-16T12:00:00.000Z'),
    thinking: [{ content: 'reasoning', signature: ' opaque+/=\n' }],
    metadata: { geminiParts: [{ text: 'Signed answer', thoughtSignature: 'opaque-provider-signature' }] },
  }] };
  const first = fixture({ modelRequest: async () => source }, true, key);
  let signed: ModelResult;
  try { signed = modelResult(JSON.parse(JSON.stringify(await first.run(() => first.model()))) as unknown); }
  finally { first.close(); }
  const messages = [{ role: 'assistant' as const, content: signed.content, modelMessages: signed.modelMessages }];
  let requests = 0;
  const next = fixture({ modelRequest: async (input) => {
    requests++;
    assert.deepEqual(input[0].modelMessages, source.modelMessages);
    return answer;
  } }, true, taskReplayKey('task-one', 'trusted-host-secret'.repeat(3)));
  try {
    await next.checkpoint({ turn: 1, attachmentsLoaded: true, messages });
    await next.run(() => next.model(undefined, messages), 1);
    assert.equal(requests, 1);
  } finally { next.close(); }
  const altered = structuredClone(messages);
  altered[0].content = [{ type: 'text', text: 'Changed envelope' }];
  const alteredMetadata = structuredClone(messages);
  alteredMetadata[0].modelMessages![0].metadata!.geminiParts = [{ fileData: { fileUri: 'gs://other/file' } }];
  for (const [input, signingKey] of [
    [altered, key], [alteredMetadata, key],
    [messages, taskReplayKey('task-two', 'trusted-host-secret'.repeat(3))],
    [[{ role: 'assistant', content: source.content, modelMessages: source.modelMessages }], key],
  ] as const) {
    const f = fixture({ modelRequest: async () => { throw new Error('Must not call provider'); } }, true, signingKey);
    try { await f.run(async () => { await assert.rejects(f.model(undefined, [...input]), /replay is unverified/); return null; }, 1); }
    finally { f.close(); }
  }
});

test('provider usage is saved directly under host turn/attempt identity and guest usage is rejected', async () => {
  const f = fixture();
  try {
    await assert.rejects(
      f.event({ kind: 'usage', text: '', metadata: { turn: 0, modelAttempt: 0, usage } }),
      /Invalid agent event/,
    );
    assert.equal(f.events.length, 0);
    assert.deepEqual(await f.run(() => f.model(), 3), answer);
    assert.deepEqual(
      f.events.filter((event) => event.kind === 'usage'),
      [{ kind: 'usage', metadata: { turn: 3, modelAttempt: 0, usage } }],
    );
    assert.deepEqual(f.callbacks, []);
  } finally {
    f.close();
  }
});

test('durable model requests require an active model journal operation', async () => {
  let requests = 0;
  const f = fixture({
    modelRequest: async () => {
      requests++;
      return answer;
    },
  });
  try {
    await assert.rejects(f.model(), /active model operation/);
    assert.equal(requests, 0);
    await assert.rejects(
      f.run(() => f.model(), 40),
      /Invalid model recovery turn/,
    );
  } finally {
    f.close();
  }
});

test('host permits at most three retryable generation attempts and accounts each separately', async () => {
  let requests = 0;
  const f = fixture({
    modelRequest: async (_messages, _state, callbacks) => {
      requests++;
      await callbacks?.onUsage?.(usage);
      throw new ModelRequestError('transport');
    },
  });
  try {
    await f.run(async () => {
      for (let i = 0; i < 3; i++) await assert.rejects(f.model(), ModelRequestError);
      await assert.rejects(f.model(), /retry budget is exhausted/);
      return null;
    });
    assert.equal(requests, 3);
    assert.deepEqual(
      f.events
        .filter((event) => event.kind === 'usage')
        .map((event) => event.metadata?.modelAttempt),
      [0, 1, 2],
    );
  } finally {
    f.close();
  }
});

test('completed generation cannot be repeated in the same turn', async () => {
  let requests = 0;
  const f = fixture({
    modelRequest: async () => {
      requests++;
      return answer;
    },
  });
  try {
    await f.run(async () => {
      await f.model();
      await assert.rejects(f.model(), /already settled/);
      return null;
    });
    await f.run(async () => {
      await assert.rejects(f.model(), /already settled/);
      return null;
    });
    assert.equal(requests, 1);
  } finally {
    f.close();
  }
});

test('host rejects generation after authentication, filtering, context and accounting failures', async () => {
  for (const failure of [
    new ModelRequestError('http', { httpStatus: 401 }),
    new ModelRequestError('quota', { httpStatus: 429 }),
    new ModelRequestError('content_filter'),
    new ModelRequestError('context_limit'),
    new ModelRequestError('callback'),
    new Error('unknown failure'),
  ]) {
    let requests = 0;
    const f = fixture({
      modelRequest: async () => {
        requests++;
        throw failure;
      },
    });
    try {
      await f.run(async () => {
        await assert.rejects(f.model(), (error) => error === failure);
        await assert.rejects(f.model(), /already settled/);
        return null;
      });
      assert.equal(requests, 1);
    } finally {
      f.close();
    }
  }
});

test('output limit allows one escalation, retaining the raised budget on transport retries', async () => {
  const budgets: (number | undefined)[] = [];
  const f = fixture({
    modelRequest: async (_messages, _state, callbacks) => {
      budgets.push(callbacks?.maxOutputTokens);
      if (budgets.length === 1) throw new ModelRequestError('output_limit');
      if (budgets.length === 2) throw new ModelRequestError('transport');
      return answer;
    },
  });
  try {
    await f.run(async () => {
      await assert.rejects(f.model(16384), /Invalid model output budget/);
      await assert.rejects(f.model(), ModelRequestError);
      await assert.rejects(f.model(), /Invalid model output budget/);
      await assert.rejects(f.model(16384), ModelRequestError);
      return f.model(16384);
    });
    assert.deepEqual(budgets, [undefined, 16384, 16384]);
  } finally {
    f.close();
  }
  const exhausted = fixture({
    modelRequest: async () => {
      throw new ModelRequestError('output_limit');
    },
  });
  try {
    await exhausted.run(async () => {
      await assert.rejects(exhausted.model(), ModelRequestError);
      await assert.rejects(exhausted.model(16384), ModelRequestError);
      await assert.rejects(exhausted.model(16384), /already settled/);
      return null;
    });
  } finally {
    exhausted.close();
  }
});

test('a retry cannot replace its transcript or cross a desktop epoch', async () => {
  let epoch = 1,
    requests = 0;
  const f = fixture({
    getState: async () => ({ mode: 'agent', epoch }),
    modelRequest: async () => {
      requests++;
      throw new ModelRequestError('transport');
    },
  });
  try {
    await f.run(async () => {
      await assert.rejects(f.model(), ModelRequestError);
      await assert.rejects(
        f.model(undefined, [{ role: 'user', content: [{ type: 'text', text: 'different' }] }]),
        /cannot change its transcript/,
      );
      epoch = 2;
      await assert.rejects(f.model(), /authorization changed/);
      return null;
    });
    assert.equal(requests, 1);
  } finally {
    f.close();
  }
});

test('usage receipt failure is typed and blocks regeneration', async () => {
  let requests = 0;
  const f = fixture({
    event: async () => {
      throw new Error('database unavailable');
    },
    modelRequest: async (_messages, _state, callbacks) => {
      requests++;
      await callbacks?.onUsage?.(usage);
      return answer;
    },
  });
  try {
    await f.run(async () => {
      await assert.rejects(
        f.model(),
        (error) => error instanceof ModelRequestError && error.kind === 'callback',
      );
      await assert.rejects(f.model(), /already settled/);
      return null;
    });
    assert.equal(requests, 1);
  } finally {
    f.close();
  }
});

test('concurrent model requests are rejected while authorization is awaiting', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0,
    states = 0;
  const f = fixture({
    getState: async () => {
      states++;
      await gate;
      return { mode: 'agent', epoch: 1 };
    },
    modelRequest: async () => {
      requests++;
      return answer;
    },
  });
  try {
    await f.run(async () => {
      const first = f.model();
      await assert.rejects(f.model(), /Concurrent model request/);
      release();
      return first;
    });
    assert.equal(requests, 1);
    assert.equal(states, 1);
  } finally {
    release();
    f.close();
  }
});

test('non-durable callers advance host usage turns only after completed generation', async () => {
  let requests = 0;
  const f = fixture(
    {
      modelRequest: async (_messages, _state, callbacks) => {
        requests++;
        await callbacks?.onUsage?.(usage);
        if (requests === 1) throw new ModelRequestError('transport');
        return answer;
      },
    },
    false,
  );
  try {
    await assert.rejects(f.model(), ModelRequestError);
    await f.model();
    await f.model();
    assert.deepEqual(
      f.events
        .filter((event) => event.kind === 'usage')
        .map((event) => [event.metadata?.turn, event.metadata?.modelAttempt]),
      [
        [0, 0],
        [0, 1],
        [1, 0],
      ],
    );
  } finally {
    f.close();
  }
});

test('model streaming goes directly to host UI and guest progress cannot overwrite it', async () => {
  const f = fixture({
    modelRequest: async (_messages, _state, callbacks) => {
      await callbacks?.onTextDelta?.('Hello ');
      await callbacks?.onTextDelta?.('directly');
      await callbacks?.onUsage?.(usage);
      return answer;
    },
  });
  try {
    assert.deepEqual(await f.run(() => f.model()), answer);
    assert.deepEqual(f.callbacks, []);
    const replies = f.events.filter((event) => event.kind === 'reply');
    assert.ok(replies.length >= 1);
    assert.ok(
      replies.every((event) => event.metadata?.turn === 0 && event.metadata.modelAttempt === 0),
    );
    const count = f.events.length;
    await f.event({
      kind: 'reply',
      text: 'stale guest text',
      metadata: { turn: 0, state: 'streaming' },
    });
    await f.event({
      kind: 'activity',
      text: '',
      metadata: { phase: 'thinking', state: 'started' },
    });
    assert.equal(f.events.length, count);
    await f.event({ kind: 'reply', text: 'Complete', metadata: { turn: 0, state: 'complete' } });
    assert.equal(f.events.length, count + 1);
  } finally {
    f.close();
  }
});

test('failed UI streaming does not discard a complete model response or its usage receipt', async () => {
  let receipts = 0;
  const f = fixture({
    event: async (kind) => {
      if (kind === 'usage') {
        receipts++;
        return;
      }
      throw new Error('UI progress delivery unavailable');
    },
    modelRequest: async (_messages, _state, callbacks) => {
      await callbacks?.onTextDelta?.('Complete provider result');
      await callbacks?.onUsage?.(usage);
      return answer;
    },
  });
  try {
    assert.deepEqual(await f.run(() => f.model()), answer);
    assert.equal(receipts, 1);
    assert.deepEqual(f.callbacks, []);
  } finally {
    f.close();
  }
});

test('host rejects oversized media before provider generation without a separate media RPC', async () => {
  let requests = 0;
  const f = fixture({
    modelRequest: async () => {
      requests++;
      return answer;
    },
  });
  try {
    await f.run(async () => {
      await assert.rejects(
        f.model(undefined, [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'a'.repeat(12_000_001) },
              },
            ],
          },
        ]),
        /12 MB model-input budget/,
      );
      return null;
    });
    assert.equal(requests, 0);
    assert.deepEqual(f.callbacks, []);
  } finally {
    f.close();
  }
});

const prefetchedValue = async (input: unknown): Promise<unknown> => {
  const outcome = record(record(input).model);
  assert.equal(outcome.attempt, 0);
  if (outcome.ok === true) return outcome.value;
  throw new RpcRemoteError(parseAgentRpcFault(outcome.fault));
};

test('combined model waits for committed journal begin and journals the exact input', async () => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Exact transcript' }] }];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0,
    committed = false;
  const f = fixture({
    recovery: {
      deliveryVersion: 2,
      load: async () => null,
      checkpoint: async () => {},
      run: async <T>(_key: string, input: unknown, fn: () => Promise<T>) => {
        assert.equal(input, messages);
        await gate;
        committed = true;
        return fn();
      },
    },
    modelRequest: async () => {
      assert.equal(committed, true);
      requests++;
      return answer;
    },
  });
  try {
    const pending = f.combined(prefetchedValue, messages);
    assert.equal(requests, 0);
    release?.();
    assert.deepEqual(await pending, answer);
    assert.equal(requests, 1);
  } finally {
    release?.();
    f.close();
  }
});

test('completed combined journal replay never invokes provider or guest operation', async () => {
  let requests = 0;
  const f = fixture({
    recovery: {
      deliveryVersion: 2,
      load: async () => null,
      checkpoint: async () => {},
      run: async <T>() => answer as T,
    },
    modelRequest: async () => {
      requests++;
      return answer;
    },
  });
  try {
    assert.deepEqual(
      await f.combined(async () => assert.fail('Replayed operation executed')),
      answer,
    );
    assert.equal(requests, 0);
  } finally {
    f.close();
  }
});

test('revocation or channel cancellation during combined begin prevents generation', async () => {
  for (const closed of [false, true]) {
    let stopped = false,
      requests = 0;
    let cancel: () => void = () => {};
    const f = fixture({
      getState: async () => ({ mode: 'agent', epoch: 1, stopped }),
      recovery: {
        deliveryVersion: 2,
        load: async () => null,
        checkpoint: async () => {},
        run: async <T>(_key: string, _input: unknown, fn: () => Promise<T>) => {
          if (closed) cancel();
          else stopped = true;
          return fn();
        },
      },
      modelRequest: async () => {
        requests++;
        return answer;
      },
    });
    cancel = f.close;
    try {
      await assert.rejects(f.combined(prefetchedValue), /authorization changed|bridge closed/i);
      assert.equal(requests, 0);
    } finally {
      f.close();
    }
  }
});

test('combined request validates transcript and model turn before reserving a journal', async () => {
  let reservations = 0;
  const f = fixture({
    recovery: {
      deliveryVersion: 2,
      load: async () => null,
      checkpoint: async () => {},
      run: async <T>(_key: string, _input: unknown, fn: () => Promise<T>) => {
        reservations++;
        return fn();
      },
    },
  });
  try {
    await assert.rejects(f.combined(prefetchedValue, { invalid: 'transcript' }));
    await assert.rejects(f.combined(prefetchedValue, [], 40));
    assert.equal(reservations, 0);
  } finally {
    f.close();
  }
});
