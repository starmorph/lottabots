import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { executeBotTask } from '../src/task-worker.ts';
import { relay } from '../src/worker-relay.ts';
import { record } from '../shared/contracts/validation.ts';
import { parseResultReservation } from '../shared/contracts/result-outbox.ts';

type Reservation = import('../shared/contracts/result-outbox.ts').ResultReservation;
const env = { RELAY_URL: 'https://relay.example', BRIDGE_SECRET: 'fixture-secret' };
function fixture({
  externalFiles = false,
  status = 200,
  preflightFails = false,
  saveFails = false,
  missingReservation = false,
  revoke = false,
  unapplied = false,
  executionFails = false,
  missingWriter = false,
  responseLoss = false,
  captureSupport = false,
  ownerUpgrade = false,
  stdout = 'Confirmed output',
}: {
  externalFiles?: boolean;
  status?: number;
  preflightFails?: boolean;
  saveFails?: boolean;
  missingReservation?: boolean;
  revoke?: boolean;
  unapplied?: boolean;
  executionFails?: boolean;
  missingWriter?: boolean;
  responseLoss?: boolean;
  captureSupport?: boolean;
  ownerUpgrade?: boolean;
  stdout?: string;
} = {}) {
  const taskId = randomUUID();
  const reservation: Reservation = {
    version: externalFiles ? 2 : 1,
    ...(externalFiles ? { fileStorageLocation: 'test:private:objects' } : {}),
    id: randomUUID(),
    token: randomBytes(32).toString('hex'),
    ...(captureSupport ? { outputCaptureVersion: 1 } : {}),
  };
  const stored = new Map<string, { data: string; digest: string }>();
  const requests: { op: string; input: Record<string, unknown>; bytes: number }[] = [];
  const order: string[] = [];
  let executions = 0,
    saves = 0,
    preflights = 0,
    modelTurns = 0,
    stopped = false,
    gatewayCaptureSupport = captureSupport;
  const result = {
    stdout,
    stderr: '',
    outputCapture: {
      complete: true,
      stdoutBytes: Buffer.byteLength(stdout),
      stderrBytes: 0,
      capturedStdoutBytes: Buffer.byteLength(stdout),
      capturedStderrBytes: 0,
      limitBytes: 1_000_000,
    },
    exitCode: 0,
    outputs: [
      {
        name: 'large.txt',
        mime: 'text/plain',
        base64: Buffer.alloc(4_500_000, 'x').toString('base64'),
      },
    ],
    callId: 'untrusted',
    uncertain: true,
    token: 'guest-supplied',
  };
  const resultWriter = {
    preflight: async (value: Reservation) => {
      preflights++;
      order.push('preflight');
      assert.deepEqual(value, reservation);
      if (preflightFails) throw Error('SECRET database credential');
    },
    save: async (value: Reservation, payload: unknown) => {
      saves++;
      order.push('save');
      assert.deepEqual(value, reservation);
      if (saveFails) throw Error('SECRET database credential');
      const data = JSON.stringify(payload),
        digest = createHash('sha256').update(data).digest('hex');
      stored.set(value.id, { data, digest });
      return { id: value.id, digest };
    },
  };
  const request: typeof globalThis.fetch = async (url, init) => {
    assert.ok(typeof url === 'string' && typeof init?.body === 'string');
    const op = new URL(url).pathname.split('/').at(-1);
    assert.ok(op);
    const input = record(JSON.parse(init.body));
    requests.push({ op, input, bytes: Buffer.byteLength(init.body) });
    if (op === 'context')
      return Response.json({
        mode: revoke && preflights ? 'human' : 'agent',
        stopped,
        epoch: 0,
        enabledTools: ['skills_run'],
        workspace: { ready: true, stopped },
        desktop: null,
      });
    if (op === 'skill-start')
      return Response.json({
        completed: false,
        acknowledgementVersion: 1,
        resultStorageVersion: 1,
      });
    if (op === 'skill-input') {
      assert.equal(input.resultStorageVersion, 1);
      return Response.json({
        sandboxId: 'sbx-fixture',
        operation: { name: 'run_command', args: { command: 'printf safe' } },
        skills: [],
        attachments: [],
        ...(missingReservation ? {} : { resultReservation: reservation }),
      });
    }
    if (op === 'skill-result-v2') {
      order.push('ack');
      assert.ok(stored.has(reservation.id), 'result must exist before callback');
      const saved = stored.get(reservation.id);
      assert.ok(saved);
      const decoded = record(JSON.parse(saved.data));
      // The pre-metadata gateway validates a strict top-level allowlist.
      if (!gatewayCaptureSupport && decoded.outputCapture !== undefined)
        return Response.json({ error: 'Invalid result fields' }, { status: 400 });
      if (responseLoss && requests.filter(({ op }) => op === 'skill-result-v2').length === 1) {
        if (ownerUpgrade) gatewayCaptureSupport = true;
        throw new TypeError('Lost receipt response');
      }
      if (status !== 200) return new Response('<html>Cloudflare denied</html>', { status });
      return Response.json({
        stored: true,
        resultId: reservation.id,
        digest: stored.get(reservation.id)?.digest,
        applied: !unapplied,
        ...(!unapplied ? { result: { stdout: 'Confirmed output', exitCode: 0 } } : {}),
      });
    }
    if (op === 'skill-finish' && input.uncertain) stopped = true;
    return Response.json({ ok: true });
  };
  const run = () =>
    executeBotTask({
      taskId,
      attemptId: 'attempt-fixture',
      ...(missingWriter ? {} : { resultWriter }),
      request: (op, input) => relay(`tasks/${taskId}`, op, input, undefined, { env, request }),
      wait: async () => {},
      skillExecutor: async ({ payload }) => {
        executions++;
        order.push('execute');
        assert.equal(
          record(payload).resultReservation,
          undefined,
          'storage capability must not reach the guest executor',
        );
        if (executionFails) throw Error('Unknown execution outcome');
        return result;
      },
      modelRequest: async () =>
        modelTurns++ === 0
          ? {
              content: [
                {
                  type: 'tool_use',
                  name: 'run_command',
                  id: 'command-fixture',
                  input: { command: 'printf safe' },
                },
              ],
              stop_reason: 'tool_use',
            }
          : { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' },
    });
  return {
    run,
    stored,
    reservation,
    requests,
    order,
    endSandbox: () => {
      stopped = true;
    },
    counts: () => ({ executions, saves, preflights, modelTurns, stopped }),
  };
}

void test('large completed result is saved before a small receipt callback, without storage secrets reaching the executor', async () => {
  const f = fixture();
  assert.equal((await f.run()).text, 'Done.');
  assert.deepEqual(f.order, ['preflight', 'execute', 'save', 'ack']);
  const saved = f.stored.get(f.reservation.id);
  assert.ok(saved && Buffer.byteLength(saved.data) > 4_000_000);
  const payload = record(JSON.parse(saved.data));
  assert.equal(payload.callId, undefined);
  assert.equal(payload.uncertain, undefined);
  assert.equal(payload.token, undefined);
  const receipt = f.requests.find(({ op }) => op === 'skill-result-v2');
  assert.ok(receipt && receipt.bytes < 1000);
  assert.deepEqual(Object.keys(receipt.input).sort(), [
    'attemptId',
    'callId',
    'digest',
    'executionId',
    'resultId',
  ]);
  assert.equal(f.counts().executions, 1);
});

void test('Cloudflare HTML403 leaves a completed result retrievable independently after sandbox shutdown', async () => {
  const f = fixture({ status: 403 });
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /saved/i);
    assert.doesNotMatch(error.message, /SECRET|Cloudflare|token/);
    return true;
  });
  f.endSandbox();
  // A fresh coordinator uses the durable-store fixture, never the dead sandbox.
  const loadStoredResult = (id: string) => {
    const saved = f.stored.get(id);
    assert.ok(saved);
    return record(JSON.parse(saved.data));
  };
  assert.equal(loadStoredResult(f.reservation.id).stdout, 'Confirmed output');
  assert.equal(f.counts().executions, 1);
  assert.equal(f.requests.filter(({ op }) => op === 'skill-result-v2').length, 1);
  assert.equal(
    f.requests.filter(({ op }) => op === 'skill-finish' || op === 'skill-result-v1').length,
    0,
  );
  const failure = record(f.requests.find(({ op }) => op === 'finish')?.input.resultFailure);
  assert.equal(failure.state, 'saved');
  assert.equal(failure.resultId, f.reservation.id);
  assert.equal(failure.digest, f.stored.get(f.reservation.id)?.digest);
});

for (const [config, step, reason] of [
  [{ preflightFails: true }, 'preflight', 'Error'],
  [{ missingReservation: true }, 'reservation', 'Error'],
  [{ revoke: true }, 'authorization', 'mode'],
  [{ missingWriter: true }, 'preflight', 'Error'],
] as const) {
  void test(`failed result-storage preparation prevents execution: ${JSON.stringify(config)}`, async (t) => {
    const f = fixture(config);
    const warn = t.mock.method(console, 'warn', () => {});
    await assert.rejects(f.run());
    // Production: the agent was told storage "could not be prepared" and no log
    // said which step stopped the command. The log names it without any values.
    const logged = warn.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((line) => line.includes('skill-not-executed'));
    assert.equal(logged.length, 1);
    const entry = record(JSON.parse(logged[0] ?? ''));
    assert.equal(entry.step, step);
    assert.equal(entry.reason, reason);
    assert.equal(entry.callId, 'command-fixture');
    assert.doesNotMatch(logged[0] ?? '', /SECRET/);
    assert.equal(f.counts().executions, 0);
    assert.equal(f.counts().saves, 0);
    assert.equal(f.counts().stopped, false);
    assert.equal(f.requests.filter(({ op }) => op === 'skill-finish').length, 0);
    assert.equal(
      record(f.requests.find(({ op }) => op === 'finish')?.input.resultFailure).state,
      'not_executed',
    );
  });
}

void test('an unconfirmed durable save never reruns the command or reports uncertain execution', async () => {
  const f = fixture({ saveFails: true });
  await assert.rejects(f.run());
  assert.equal(f.counts().executions, 1);
  assert.equal(f.counts().saves, 1);
  assert.equal(f.counts().stopped, false);
  assert.equal(
    f.requests.filter(({ op }) => op === 'skill-finish' || op === 'skill-result-v2').length,
    0,
  );
  assert.equal(
    record(f.requests.find(({ op }) => op === 'finish')?.input.resultFailure).state,
    'save_unconfirmed',
  );
});

void test('late saved results do not let the model continue when the receiver declines application', async () => {
  const f = fixture({ unapplied: true });
  await assert.rejects(f.run());
  assert.equal(f.counts().modelTurns, 1);
  assert.equal(f.counts().executions, 1);
  assert.equal(f.stored.size, 1);
  assert.equal(
    record(f.requests.find(({ op }) => op === 'finish')?.input.resultFailure).state,
    'saved',
  );
});

void test('actual executor failure still reports uncertainty once and never writes a fabricated result', async () => {
  const f = fixture({ executionFails: true });
  await assert.rejects(f.run());
  assert.equal(f.counts().executions, 1);
  assert.equal(f.counts().saves, 0);
  assert.equal(
    f.requests.filter(({ op, input }) => op === 'skill-finish' && input.uncertain).length,
    1,
  );
});

void test('lost small receipt response retries only the reference after one durable save and execution', async () => {
  const f = fixture({ responseLoss: true });
  assert.equal((await f.run()).text, 'Done.');
  assert.equal(f.counts().executions, 1);
  assert.equal(f.counts().saves, 1);
  const receipts = f.requests.filter(({ op }) => op === 'skill-result-v2');
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts[0]?.input, receipts[1]?.input);
  assert.ok(receipts.every(({ bytes }) => bytes < 1000));
});

void test('repeated callback failures retain the saved result after three bounded receipt attempts', async () => {
  const f = fixture({ status: 503 });
  await assert.rejects(f.run());
  assert.equal(f.counts().executions, 1);
  assert.equal(f.counts().saves, 1);
  assert.equal(f.stored.size, 1);
  assert.equal(f.requests.filter(({ op }) => op === 'skill-result-v2').length, 3);
  assert.equal(f.counts().stopped, false);
  assert.equal(
    record(f.requests.find(({ op }) => op === 'finish')?.input.resultFailure).state,
    'saved',
  );
});

void test('a new worker preserves full output but omits unadvertised metadata for an older gateway', async () => {
  const stdout = '🙂 full output\n'.repeat(2000);
  const f = fixture({ stdout });
  assert.equal((await f.run()).text, 'Done.');
  const saved = f.stored.get(f.reservation.id);
  assert.ok(saved);
  const payload = record(JSON.parse(saved.data));
  assert.equal(payload.stdout, stdout);
  assert.equal(payload.outputCapture, undefined);
  assert.equal(f.counts().executions, 1);
  assert.equal(f.counts().saves, 1);
});

void test('a metadata-capable gateway receives capture metadata only after explicit reservation negotiation', async () => {
  const f = fixture({ captureSupport: true });
  assert.equal((await f.run()).text, 'Done.');
  const saved = f.stored.get(f.reservation.id);
  assert.ok(saved);
  const payload = record(JSON.parse(saved.data));
  assert.equal(record(payload.outputCapture).complete, true);
  assert.equal(record(payload.outputCapture).stdoutBytes, Buffer.byteLength('Confirmed output'));
});

void test('owner upgrade during lost receipt delivery preserves the original negotiated bytes and digest', async () => {
  const f = fixture({
    responseLoss: true,
    ownerUpgrade: true,
    stdout: 'retained output'.repeat(2000),
  });
  assert.equal((await f.run()).text, 'Done.');
  const saved = f.stored.get(f.reservation.id);
  assert.ok(saved);
  assert.equal(record(JSON.parse(saved.data)).outputCapture, undefined);
  const receipts = f.requests.filter(({ op }) => op === 'skill-result-v2');
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts[0]?.input, receipts[1]?.input);
  assert.equal(f.counts().saves, 1);
  assert.equal(f.counts().executions, 1);
});

void test('capture capability is optional for legacy reservations and validates the exact supported version', () => {
  const legacy = { version: 1, id: randomUUID(), token: randomBytes(32).toString('hex') };
  assert.equal(parseResultReservation(legacy).outputCaptureVersion, undefined);
  assert.equal(
    parseResultReservation({ ...legacy, outputCaptureVersion: 1 }).outputCaptureVersion,
    1,
  );
  for (const outputCaptureVersion of [null, false, 0, 2, '1'])
    assert.throws(
      () => parseResultReservation({ ...legacy, outputCaptureVersion }),
      /Invalid result reservation/,
    );
});

void test('external file reservation stays host-only through receipt loss and never reruns execution', async () => {
  const f = fixture({ externalFiles: true, responseLoss: true });
  assert.equal((await f.run()).text, 'Done.');
  assert.equal(f.counts().executions, 1);
  assert.equal(f.counts().saves, 1);
  const receipts = f.requests.filter(({ op }) => op === 'skill-result-v2');
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts[0]?.input, receipts[1]?.input);
});
void test('external file preflight failure prevents execution without legacy fallback', async () => {
  const f = fixture({ externalFiles: true, preflightFails: true });
  await assert.rejects(f.run());
  assert.equal(f.counts().executions, 0);
  assert.equal(f.counts().saves, 0);
  assert.equal(f.requests.filter(({ op }) => op === 'skill-finish').length, 0);
});
void test('external file reservation rejects unknown versions and missing locations', () => {
  const base = { id: randomUUID(), token: randomBytes(32).toString('hex') };
  for (const value of [
    { version: 2 },
    { version: 3, fileStorageLocation: 'test' },
    { version: 1, fileStorageLocation: 'test' },
  ])
    assert.throws(() => parseResultReservation({ ...base, ...value }), /Invalid/);
});
