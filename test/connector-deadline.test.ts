import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { executeConnector } from '../src/connections/execution.ts';
import { ConnectionError } from '../src/connections/http.ts';
import { trackRequests } from '../src/connections/request-scope.ts';
import type { ConnectorClient } from '../src/connections/types.ts';
import { record } from '../shared/contracts/validation.ts';

type Ports = Parameters<typeof executeConnector>[0];
const never = new Promise<never>(() => {});

/** One granted tool; its effect, the client and its call are supplied per test. */
function setup(
  client: () => Promise<Pick<ConnectorClient, 'callTool'>>,
  effect: 'read' | 'write' = 'read',
  { tracked = false }: { tracked?: boolean } = {},
) {
  const finished: string[] = [];
  let calls = 0;
  const ports = {
    deadlineMs: 30,
    repository: {
      connection: async () => ({ id: 'c', definitionId: 'service', version: 1 }),
      grants: async () => [{ botId: 'bot', tools: ['search'], version: 1, allowWrites: true }],
      reserveOperation: async () => ({ fresh: true }),
      finishOperation: async (_task: string, _call: string, state: string) => {
        finished.push(state);
        return { state, result: null };
      },
    },
    context: () => {},
    live: () => ({
      checked: true,
      token: 'token',
      tools: [{ name: 'search', effect, validateInput: async () => true }],
    }),
    assert: () => {},
    client: async () => {
      const ready = await client();
      return {
        callTool: (...args: Parameters<ConnectorClient['callTool']>) => {
          calls++;
          return ready.callTool(...args);
        },
      };
    },
    redact: (value: unknown) => value,
    tracksRequests: () => tracked,
  } as unknown as Ports;
  const run = () =>
    executeConnector(ports, {
      taskId: 'task',
      callId: 'call',
      botId: 'bot',
      connectionId: 'c',
      toolName: 'search',
      args: { query: 'SECRET-QUERY' },
      authorize: async () => {},
    });
  return { run, finished, calls: () => calls };
}

test('a connector that cannot start before the deadline reports that nothing was sent', async () => {
  let resolveClient: (client: Pick<ConnectorClient, 'callTool'>) => void = () => {};
  const f = setup(
    () =>
      new Promise((resolve) => {
        resolveClient = resolve;
      }),
  );
  await assert.rejects(f.run(), (error: { code?: string; message: string }) => {
    assert.equal(error.code, 'timeout');
    assert.match(error.message, /could not start within .* seconds\. Nothing was sent\./);
    return true;
  });
  // A client that becomes ready after the deadline must never send the call.
  resolveClient({ callTool: async () => ({ content: [] }) });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.finished, ['unknown']);
});

function connectorLogs(t: TestContext) {
  const info = t.mock.method(console, 'info', () => {});
  return () =>
    info.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((line) => line.includes('"connector-call"'))
      .map((line) => {
        assert.doesNotMatch(line, /SECRET-QUERY/, 'arguments are never logged');
        return record(JSON.parse(line));
      });
}

test('a sent write with no answer by the deadline is unconfirmed and says why', async (t) => {
  const logs = connectorLogs(t);
  const f = setup(async () => ({ callTool: () => never }), 'write');
  await assert.rejects(f.run(), (error: { code?: string; message: string }) => {
    assert.equal(error.code, 'outcome_unknown');
    assert.match(error.message, /did not respond within .* seconds/);
    return true;
  });
  assert.equal(f.calls(), 1);
  assert.deepEqual(f.finished, ['unknown']);
  const [entry] = logs();
  assert.equal(entry.outcome, 'unconfirmed');
  assert.equal(entry.code, 'deadline');
  assert.equal(entry.callId, 'call');
  assert.equal(entry.toolName, 'search');
  const steps = record(entry.steps);
  assert.equal(typeof steps.sent, 'number');
  assert.equal(steps.responded, undefined, 'the log shows the call never got an answer');
});

test('a connector call that answers within the deadline returns its result', async (t) => {
  const logs = connectorLogs(t);
  const f = setup(async () => ({
    callTool: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { content: [{ type: 'text', text: 'found' }] };
    },
  }));
  const result = record(await f.run());
  assert.deepEqual(result.content, [{ type: 'text', text: 'found' }]);
  assert.deepEqual(f.finished, ['completed']);
  const [entry] = logs();
  assert.equal(entry.outcome, 'completed');
  assert.deepEqual(Object.keys(record(entry.steps)), ['clientReady', 'sent', 'responded']);
});

const rejected = (httpStatus: number) => async () => {
  throw new ConnectionError('tool_error', `Notion rejected the request (HTTP ${httpStatus}).`, {
    httpStatus,
  });
};

test('a sent read with no answer stays unconfirmed, so it is never sent again', async (t) => {
  const logs = connectorLogs(t);
  const f = setup(async () => ({ callTool: () => never }), 'read');
  await assert.rejects(f.run(), { code: 'outcome_unknown' });
  assert.equal(logs()[0]?.outcome, 'unconfirmed');
});

test('a read the service answers with a server error reaches the agent', async (t) => {
  const logs = connectorLogs(t);
  const f = setup(async () => ({ callTool: rejected(503) }), 'read');
  await assert.rejects(f.run(), { code: 'read_failed', message: 'Notion rejected the request (HTTP 503).' });
  assert.equal(logs()[0]?.outcome, 'failed');
});

test('a read the service rejects reports the service answer', async () => {
  const f = setup(async () => ({ callTool: rejected(404) }), 'read');
  await assert.rejects(f.run(), { code: 'read_failed', message: 'Notion rejected the request (HTTP 404).' });
});

test('a write the service rejects with a client error is definite, not unconfirmed', async () => {
  const f = setup(async () => ({ callTool: rejected(400) }), 'write');
  await assert.rejects(f.run(), { code: 'tool_error', message: 'Notion rejected the request (HTTP 400).' });
});

test('a write that fails with a server error stays unconfirmed and is never retried', async () => {
  const f = setup(async () => ({ callTool: rejected(502) }), 'write');
  await assert.rejects(f.run(), { code: 'outcome_unknown' });
  assert.equal(f.calls(), 1);
});

const tooLarge = async () => {
  throw new ConnectionError('response_too_large', "Notion's response was larger than 400 KB. Request less at once: set page_size (for example 10) and follow next_cursor.", { httpStatus: 200 });
};

test('a read whose answer is too large reaches the agent with how to ask for less', async () => {
  const f = setup(async () => ({ callTool: tooLarge }), 'read');
  await assert.rejects(f.run(), { code: 'read_failed', message: /larger than 400 KB.*page_size/ });
});

test('an unconfirmed write names the tool and the actual reason', async () => {
  const f = setup(async () => ({ callTool: tooLarge }), 'write');
  await assert.rejects(f.run(), {
    code: 'outcome_unknown',
    message: /^search could not be confirmed: Notion's response was larger than 400 KB\..* It was not retried\./,
  });
});

/** A client that sends only through a tracked fetch, like the built-in ones. */
function trackedClient(before: () => Promise<void>, response: () => Promise<Response>) {
  let requests = 0;
  const fetch = trackRequests(async () => {
    requests++;
    return response();
  });
  return {
    requests: () => requests,
    client: {
      callTool: async () => {
        await before();
        const answer = await fetch('https://connector.example/mcp', { method: 'POST' });
        return { content: [{ type: 'text', text: await answer.text() }] };
      },
    },
  };
}

test('a client that fails before its request starts is certain, even for a write', async (t) => {
  const logs = connectorLogs(t);
  const f = setup(
    async () => ({
      callTool: () => {
        throw new ConnectionError('reconnect_required', 'Check the MCP connection before using tools.');
      },
    }),
    'write',
    { tracked: true },
  );
  await assert.rejects(f.run(), { code: 'reconnect_required' });
  assert.equal(logs()[0]?.outcome, 'not_sent');
  assert.equal(record(logs()[0]?.steps).sent, undefined);
});

test('a request that would start after the deadline is refused, so nothing was sent stays true', async () => {
  const remote = trackedClient(
    () => new Promise((resolve) => setTimeout(resolve, 60)),
    async () => new Response('applied'),
  );
  const f = setup(async () => remote.client, 'write', { tracked: true });
  await assert.rejects(f.run(), { code: 'timeout', message: /Nothing was sent/ });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(remote.requests(), 0, 'the late request never reached the service');
});

test('a tracked request that started and then failed stays unconfirmed for a write', async () => {
  const remote = trackedClient(async () => {}, async () => {
    throw new ConnectionError('outcome_unknown', 'The MCP request could not be confirmed. It was not retried.');
  });
  const f = setup(async () => remote.client, 'write', { tracked: true });
  await assert.rejects(f.run(), { code: 'outcome_unknown' });
  assert.equal(remote.requests(), 1);
});

test('an untracked adapter that fails after it is called still counts as sent', async () => {
  const f = setup(
    async () => ({
      callTool: () => {
        throw new ConnectionError('reconnect_required', 'Adapter failure.');
      },
    }),
    'write',
  );
  await assert.rejects(f.run(), { code: 'outcome_unknown' });
});
