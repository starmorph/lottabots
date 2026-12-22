import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from '../src/agent.ts';
import { ModelRequestError, type ModelFailureKind } from '../src/providers/model-failure.ts';
import type {
  AgentOptions,
  AgentState,
  ModelCallbacks,
  ModelResult,
  Recovery,
  TranscriptMessage,
} from '../shared/contracts/model.ts';

const answer: ModelResult = {
  content: [{ type: 'text', text: 'Finished.' }],
  stop_reason: 'end_turn',
};
const toolTurn: ModelResult = {
  content: [{ type: 'tool_use', name: 'list_artifacts', id: 'saved-tool', input: {} }],
  stop_reason: 'tool_use',
};
type ModelCall = (callbacks: ModelCallbacks, attempt: number) => Promise<ModelResult>;
function fixture({
  model,
  previousTool = false,
  search = false,
  version,
}: {
  model: ModelCall;
  previousTool?: boolean;
  search?: boolean;
  version?: 'legacy' | 2;
}) {
  let attempts = 0,
    tools = 0;
  const state: AgentState = {
    mode: 'agent',
    epoch: 0,
    stopped: false,
    prompt: 'Do the work',
    enabledTools: search ? ['files', 'web_search'] : ['files'],
  };
  const events: { kind: string; text: string; metadata?: Record<string, unknown> }[] = [];
  const calls: { messages: TranscriptMessage[]; budget: number | undefined }[] = [];
  const operations: string[] = [];
  const recovery: Recovery | undefined =
    version === undefined
      ? undefined
      : {
          async load() {
            if (version === 2) this.deliveryVersion = 2;
            return null;
          },
          async checkpoint() {},
          async run<T>(key: string, _input: unknown, execute: () => Promise<T>): Promise<T> {
            operations.push(key);
            return execute();
          },
        };
  const options: AgentOptions = {
    retryWait: async () => {},
    getState: async () => ({ ...state }),
    action: async () => {
      throw Error('No computer action expected');
    },
    event: async (kind, text, metadata) => {
      events.push({ kind, text, metadata });
    },
    tool: async () => {
      tools++;
      return { contents: 'durable result' };
    },
    modelRequest: async (messages, _state, callbacks = {}) => {
      calls.push({ messages: structuredClone(messages), budget: callbacks.maxOutputTokens });
      if (previousTool && calls.length === 1) return toolTurn;
      return model(callbacks, attempts++);
    },
    ...(recovery ? { recovery } : {}),
  };
  return {
    run: () => runAgent(options),
    events,
    calls,
    state,
    operations,
    counts: () => ({ attempts, tools }),
  };
}

for (const kind of ['transport', 'timeout', 'stream', 'parse'] as const) {
  void test(`a ${kind} model failure retries the same turn without replaying its previous tool`, async () => {
    const f = fixture({
      previousTool: true,
      version: 2,
      model: async (_callbacks, attempt) => {
        if (!attempt) throw new ModelRequestError(kind);
        return answer;
      },
    });
    assert.equal(await f.run(), 'Finished.');
    assert.deepEqual(f.counts(), { attempts: 2, tools: 1 });
    assert.deepEqual(f.calls[1]?.messages, f.calls[2]?.messages);
    assert.deepEqual(f.operations, ['model:0', 'tool:0:0', 'model:1']);
  });
}

for (const status of [408, 429, 500, 502, 503, 504]) {
  void test(`explicit model HTTP ${status} retries inside a single local turn`, async () => {
    const f = fixture({
      model: async (_callbacks, attempt) => {
        if (!attempt) throw new ModelRequestError('http', { httpStatus: status });
        return answer;
      },
    });
    assert.equal(await f.run(), 'Finished.');
    assert.equal(f.counts().attempts, 2);
    assert.deepEqual(f.calls[0]?.messages, f.calls[1]?.messages);
  });
}

void test('model transient retries stop after three attempts', async () => {
  const failure = new ModelRequestError('stream');
  const f = fixture({
    model: async () => {
      throw failure;
    },
  });
  await assert.rejects(f.run(), (error: unknown) => error === failure);
  assert.equal(f.counts().attempts, 3);
  assert.equal(f.counts().tools, 0);
});

void test('output exhaustion retries once with a larger budget and the identical transcript', async () => {
  const f = fixture({
    model: async (_callbacks, attempt) => {
      if (!attempt) throw new ModelRequestError('output_limit');
      return answer;
    },
  });
  assert.equal(await f.run(), 'Finished.');
  assert.deepEqual(
    f.calls.map(({ budget }) => budget ?? 4096),
    [4096, 16384],
  );
  assert.deepEqual(f.calls[0]?.messages, f.calls[1]?.messages);
});

void test('a second output-limit failure does not retry the exhausted budget again', async () => {
  const failure = new ModelRequestError('output_limit');
  const f = fixture({
    model: async () => {
      throw failure;
    },
  });
  await assert.rejects(f.run(), (error: unknown) => error === failure);
  assert.deepEqual(
    f.calls.map(({ budget }) => budget ?? 4096),
    [4096, 16384],
  );
});

for (const kind of ['transport', 'timeout', 'stream', 'parse', 'output_limit'] as const) {
  void test(`read-only native search retries ${kind} within the bounded model attempt budget`, async () => {
    const failure = new ModelRequestError(kind);
    const f = fixture({
      search: true,
      model: async () => {
        throw failure;
      },
    });
    await assert.rejects(f.run(), (error: unknown) => error === failure);
    assert.equal(f.counts().attempts, kind === 'output_limit' ? 2 : 3);
    assert.equal(f.counts().tools, 0);
  });
}

void test('native search permits retry after an explicit rate-limit rejection', async () => {
  const f = fixture({
    search: true,
    model: async (_callbacks, attempt) => {
      if (!attempt) throw new ModelRequestError('http', { httpStatus: 429 });
      return answer;
    },
  });
  assert.equal(await f.run(), 'Finished.');
  assert.equal(f.counts().attempts, 2);
});

for (const [kind, httpStatus] of [
  ['http', 403],
  ['quota', 429],
  ['configuration', undefined],
  ['content_filter', undefined],
  ['context_limit', undefined],
  ['callback', undefined],
] satisfies [ModelFailureKind, number | undefined][]) {
  void test(`model ${kind}/${httpStatus ?? 'none'} failure is not retried`, async () => {
    const failure = new ModelRequestError(kind, { httpStatus });
    const f = fixture({
      model: async () => {
        throw failure;
      },
    });
    await assert.rejects(f.run(), (error: unknown) => error === failure);
    assert.equal(f.counts().attempts, 1);
  });
}

for (const change of ['stopped', 'mode', 'epoch'] as const) {
  void test(`changing ${change} after a failed model attempt prevents another request`, async () => {
    const f = fixture({
      model: async () => {
        if (change === 'stopped') f.state.stopped = true;
        if (change === 'mode') f.state.mode = 'human';
        if (change === 'epoch') f.state.epoch = 1;
        throw new ModelRequestError('stream');
      },
    });
    await f.run().catch(() => {});
    assert.equal(f.counts().attempts, 1);
    assert.equal(f.counts().tools, 0);
  });
}

void test('retry replaces partial text and reports usage for distinct model attempts', async () => {
  const f = fixture({
    model: async (callbacks, attempt) => {
      await callbacks.onTextDelta?.(attempt === 0 ? 'Discarded partial.' : 'Finished.');
      await callbacks.onUsage?.({
        provider: 'openai',
        model: 'fixture',
        known: true,
        inputTokens: 2,
        outputTokens: 1,
        totalTokens: 3,
      });
      if (attempt === 0) throw new ModelRequestError('stream');
      return answer;
    },
  });
  assert.equal(await f.run(), 'Finished.');
  const replies = f.events.filter(({ kind }) => kind === 'reply');
  assert.ok(replies.some(({ text }) => text === 'Discarded partial.'));
  assert.ok(replies.some(({ text }) => text === 'Finished.'));
  assert.ok(replies.every(({ text }) => !text.includes('Discarded partial.Finished.')));
  const firstPartial = replies.findIndex(({ text }) => text === 'Discarded partial.');
  assert.ok(replies.slice(firstPartial + 1).some(({ text }) => text === ''));
  assert.deepEqual(
    f.events
      .filter(({ kind }) => kind === 'usage')
      .map(({ metadata }) => [metadata?.turn, metadata?.modelAttempt]),
    [
      [0, 0],
      [0, 1],
    ],
  );
});

void test('legacy durable recovery does not regenerate a failed model request', async () => {
  const failure = new ModelRequestError('stream');
  const f = fixture({
    version: 'legacy',
    model: async () => {
      throw failure;
    },
  });
  await assert.rejects(f.run(), (error: unknown) => error === failure);
  assert.equal(f.counts().attempts, 1);
  assert.deepEqual(f.operations, ['model:0']);
});

void test('unclassified model errors are never retried', async () => {
  const failure = new Error('Unclassified failure');
  const f = fixture({
    model: async () => {
      throw failure;
    },
  });
  await assert.rejects(f.run(), (error: unknown) => error === failure);
  assert.equal(f.counts().attempts, 1);
});

void test('all three generation attempts retain separate usage identities', async () => {
  const f = fixture({
    model: async (callbacks, attempt) => {
      await callbacks.onUsage?.({
        provider: 'openai',
        model: 'fixture',
        known: true,
        inputTokens: 2,
        outputTokens: 1,
        totalTokens: 3,
      });
      if (attempt < 2) throw new ModelRequestError('stream');
      return answer;
    },
  });
  assert.equal(await f.run(), 'Finished.');
  assert.deepEqual(
    f.events
      .filter(({ kind }) => kind === 'usage')
      .map(({ metadata }) => [metadata?.turn, metadata?.modelAttempt]),
    [
      [0, 0],
      [0, 1],
      [0, 2],
    ],
  );
});

void test('interrupted provider search can recover without dispatching search locally or replaying a previous tool', async () => {
  const f = fixture({
    search: true,
    previousTool: true,
    version: 2,
    model: async (callbacks, attempt) => {
      await callbacks.onToolActivity?.('web_search', 'started');
      await callbacks.onUsage?.({
        provider: 'openai',
        model: 'fixture',
        known: true,
        inputTokens: 2,
        outputTokens: 1,
        totalTokens: 3,
      });
      if (attempt === 0) throw new ModelRequestError('stream');
      await callbacks.onToolActivity?.('web_search', 'finished');
      return answer;
    },
  });
  assert.equal(await f.run(), 'Finished.');
  assert.deepEqual(f.counts(), { attempts: 2, tools: 1 });
  assert.deepEqual(f.operations, ['model:0', 'tool:0:0', 'model:1']);
  assert.deepEqual(
    f.events
      .filter(({ kind }) => kind === 'usage')
      .map(({ metadata }) => [metadata?.turn, metadata?.modelAttempt]),
    [
      [1, 0],
      [1, 1],
    ],
  );
});
