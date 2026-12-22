import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { executeBotTask } from '../src/task-worker.ts';
import { relay } from '../src/worker-relay.ts';
import { record } from '../shared/contracts/validation.ts';
import {
  parseResultReservation,
  type ResultReservation,
} from '../shared/contracts/result-outbox.ts';

const marker = 'PRIVATE_COMMAND_RESULT_DENIED_BY_EDGE';
const env = { RELAY_URL: 'https://relay.example', BRIDGE_SECRET: 'fixture-secret' };
function fixture({
  lostApply = false,
  lostReserve = false,
  missingWriter = false,
  rejectApply = false,
  failCompleteWrite = false,
  wrongDigest = false,
  unsupportedVersion = false,
  skillStartVersion,
  rejectSkillStart = false,
}: {
  lostApply?: boolean;
  lostReserve?: boolean;
  missingWriter?: boolean;
  rejectApply?: boolean;
  failCompleteWrite?: boolean;
  wrongDigest?: boolean;
  unsupportedVersion?: boolean;
  skillStartVersion?: number;
  rejectSkillStart?: boolean;
} = {}) {
  const taskId = randomUUID();
  const skillReservation: ResultReservation = {
    version: 1,
    id: randomUUID(),
    token: randomBytes(32).toString('hex'),
  };
  const reservations = new Map<
    string,
    { reservation: ResultReservation; digest: string; bytes: number; phase: string }
  >();
  const journals = new Map<string, Record<string, unknown>>();
  const applied = new Map<string, Record<string, unknown>>();
  const requests: { op: string; body: string; input: Record<string, unknown> }[] = [];
  const toolReceipts = new Map<string, unknown>();
  const checkpoints: Record<string, unknown>[] = [];
  const phaseApplications: string[] = [];
  let revision = 0,
    executions = 0,
    modelCalls = 0,
    journalWrites = 0,
    rejectedBodies = 0;
  let reserveLost = false,
    applyLost = false;
  let skillResult: Record<string, unknown> | undefined,
    skillDigest = '';
  const request: typeof globalThis.fetch = async (url, init) => {
    assert.ok(typeof url === 'string' && typeof init?.body === 'string');
    const op = new URL(url).pathname.split('/').at(-1);
    assert.ok(op);
    const input = record(JSON.parse(init.body));
    requests.push({ op, body: init.body, input });
    // Model history, quoted model text, tool results and transcript copies all
    // contain these bytes. The edge rejects every journal echo of those bytes.
    if (op.startsWith('recovery') && init.body.includes(marker)) {
      rejectedBodies++;
      return new Response('<html>Forbidden</html>', { status: 403 });
    }
    if (op === 'context')
      return Response.json({
        mode: 'agent',
        stopped: false,
        epoch: 0,
        history: [{ role: 'system', text: `Earlier saved output: ${marker}` }],
        enabledTools: ['skills_run'],
        workspace: { ready: true, stopped: false },
        desktop: null,
      });
    if (op === 'recovery' && input.phase === 'load')
      return Response.json({
        revision,
        deliveryVersion: 2,
        journalStorageVersion: unsupportedVersion ? 99 : 1,
        ...(skillStartVersion === undefined ? {} : { skillStartVersion }),
      });
    if (op === 'recovery-v3') {
      if (input.phase === 'reserve') {
        const reservation = parseResultReservation(input.reservation);
        assert.equal(typeof input.digest, 'string');
        assert.equal(typeof input.bytes, 'number');
        assert.equal(typeof input.payloadPhase, 'string');
        if (
          typeof input.digest !== 'string' ||
          typeof input.bytes !== 'number' ||
          typeof input.payloadPhase !== 'string'
        )
          throw Error('Invalid metadata');
        const value = {
          reservation,
          digest: input.digest,
          bytes: input.bytes,
          phase: input.payloadPhase,
        };
        const existing = reservations.get(reservation.id);
        if (existing) assert.deepEqual(value, existing);
        else reservations.set(reservation.id, value);
        if (lostReserve && !reserveLost) {
          reserveLost = true;
          throw new TypeError('Lost reserve response');
        }
        return Response.json({ reserved: true });
      }
      assert.equal(input.phase, 'apply');
      if (rejectApply) return new Response('<html>Forbidden</html>', { status: 403 });
      const id = String(input.payloadId),
        reservation = reservations.get(id),
        payload = journals.get(id);
      assert.ok(reservation && payload);
      assert.equal(input.digest, reservation.digest);
      let response = applied.get(id);
      if (!response) {
        const phase = String(payload.phase);
        assert.equal(phase, reservation.phase);
        phaseApplications.push(`${phase}:${typeof payload.key === 'string' ? payload.key : ''}`);
        if (phase === 'checkpoint') {
          assert.equal(payload.revision, revision);
          checkpoints.push(record(payload.checkpoint));
          response = { revision: ++revision };
        } else if (phase === 'begin') {
          response = toolReceipts.has(String(payload.key))
            ? { completed: true, result: toolReceipts.get(String(payload.key)) }
            : { completed: false };
        } else {
          assert.equal(phase, 'complete');
          toolReceipts.set(String(payload.key), payload.result);
          response = { ok: true };
        }
        applied.set(id, response);
      }
      if (lostApply && !applyLost && payload.phase === 'complete' && payload.key === 'tool:0:0') {
        applyLost = true;
        throw new TypeError('Lost apply response');
      }
      return Response.json(response);
    }
    if (op === 'skill-start-v2' && rejectSkillStart)
      return new Response('Unavailable', { status: 404 });
    if (op === 'skill-start-v2')
      assert.deepEqual(Object.keys(input).sort(), ['attemptId', 'callId', 'executionId']);
    if (op === 'skill-start' || op === 'skill-start-v2')
      return Response.json({
        completed: false,
        acknowledgementVersion: 1,
        resultStorageVersion: 1,
      });
    if (op === 'skill-input')
      return Response.json({
        sandboxId: 'sbx-fixture',
        operation: { name: 'run_command', args: { command: 'printf completed' } },
        skills: [],
        attachments: [],
        resultReservation: skillReservation,
      });
    if (op === 'skill-result-v2')
      return Response.json({
        stored: true,
        resultId: skillReservation.id,
        digest: skillDigest,
        applied: true,
        result: skillResult,
      });
    return Response.json({ ok: true });
  };
  const journalWriter = async (reservation: ResultReservation, value: unknown) => {
    const storedReservation = reservations.get(reservation.id);
    assert.ok(storedReservation);
    assert.deepEqual(storedReservation.reservation, reservation);
    const payload = record(value),
      data = JSON.stringify(payload);
    const digest = createHash('sha256').update(data).digest('hex');
    assert.equal(digest, storedReservation.digest);
    assert.equal(Buffer.byteLength(data), storedReservation.bytes);
    if (failCompleteWrite && payload.phase === 'complete' && payload.key === 'tool:0:0')
      throw new Error('Private journal write unavailable');
    journals.set(reservation.id, structuredClone(payload));
    journalWrites++;
    return { id: reservation.id, digest: wrongDigest ? '0'.repeat(64) : digest };
  };
  const run = () =>
    executeBotTask({
      taskId,
      attemptId: 'attempt-fixture',
      durable: true,
      modelIdentity: { provider: 'openai', model: 'fixture' },
      ...(missingWriter ? {} : { journalWriter }),
      request: (op, input) => relay(`tasks/${taskId}`, op, input, undefined, { env, request }),
      resultWriter: {
        preflight: async () => {},
        save: async (_reservation, value) => {
          skillResult = record(value);
          skillDigest = createHash('sha256').update(JSON.stringify(value)).digest('hex');
          return { id: skillReservation.id, digest: skillDigest };
        },
      },
      wait: async () => {},
      skillExecutor: async () => {
        executions++;
        return { stdout: marker.repeat(300), stderr: '', exitCode: 0 };
      },
      modelRequest: async (messages) => {
        assert.ok(
          JSON.stringify(messages).includes(marker),
          'Model receives hydrated full history/results',
        );
        modelCalls++;
        if (modelCalls === 1)
          return {
            content: [
              { type: 'text', text: `I inspected ${marker}` },
              {
                type: 'tool_use',
                name: 'run_command',
                id: 'saved-command',
                input: { command: 'printf completed' },
              },
            ],
            modelMessages: [{ role: 'assistant', content: `Provider replay copy ${marker}` }],
            stop_reason: 'tool_use',
          };
        assert.ok(
          messages.some((message) =>
            message.content.some(
              (block) =>
                block.type === 'tool_result' && JSON.stringify(block).includes(marker.repeat(300)),
            ),
          ),
        );
        return { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' };
      },
    });
  return {
    run,
    requests,
    journals,
    checkpoints,
    phaseApplications,
    state: () => ({ executions, modelCalls, journalWrites, rejectedBodies }),
  };
}

void test('complete tool lifecycle keeps every journal payload off the public callback and reaches the next model turn', async () => {
  const f = fixture();
  assert.equal((await f.run()).text, 'Done.');
  assert.deepEqual(
    {
      executions: f.state().executions,
      modelCalls: f.state().modelCalls,
      rejectedBodies: f.state().rejectedBodies,
    },
    { executions: 1, modelCalls: 2, rejectedBodies: 0 },
  );
  assert.ok(
    f.checkpoints.some(
      (value) => value.turn === 1 && JSON.stringify(value).includes(marker.repeat(300)),
    ),
  );
  assert.ok(
    [...f.journals.values()].some(
      (value) =>
        value.phase === 'begin' &&
        value.key === 'model:1' &&
        JSON.stringify(value.input).includes(marker.repeat(300)),
    ),
  );
  assert.ok(
    [...f.journals.values()].some(
      (value) =>
        value.phase === 'complete' &&
        value.key === 'model:0' &&
        JSON.stringify(value.result).includes(`Provider replay copy ${marker}`),
    ),
  );
  const callbacks = f.requests.filter(({ op }) => op.startsWith('recovery'));
  assert.ok(
    callbacks.every(({ body }) => !body.includes(marker) && Buffer.byteLength(body) < 1500),
  );
  assert.ok(
    callbacks.every(
      ({ op, input }) => op === (input.phase === 'load' ? 'recovery' : 'recovery-v3'),
    ),
  );
});

for (const option of ['lostReserve', 'lostApply'] as const) {
  void test(`a ${option} response retries only its small callback and never repeats execution or persistence`, async () => {
    const f = fixture({ [option]: true });
    assert.equal((await f.run()).text, 'Done.');
    assert.equal(f.state().executions, 1);
    assert.equal(f.state().rejectedBodies, 0);
    assert.equal(f.state().journalWrites, f.journals.size);
    assert.equal(f.phaseApplications.filter((value) => value === 'complete:tool:0:0').length, 1);
    const duplicates = f.requests.filter(({ op }) => op === 'recovery-v3').map(({ body }) => body);
    assert.ok(new Set(duplicates).size < duplicates.length);
  });
}

for (const option of [
  'missingWriter',
  'rejectApply',
  'wrongDigest',
  'unsupportedVersion',
] as const) {
  void test(`journal ${option} fails closed before execution without a raw-payload fallback`, async () => {
    const f = fixture({ [option]: true });
    await assert.rejects(f.run());
    assert.equal(f.state().executions, 0);
    assert.equal(f.state().modelCalls, 0);
    assert.ok(
      f.requests
        .filter(({ op }) => op.startsWith('recovery'))
        .every(({ body }) => !body.includes(marker)),
    );
    assert.ok(f.requests.every(({ op }) => op !== 'recovery-v2'));
  });
}

void test('private completion write failure never reruns the completed command or falls back to public raw output', async () => {
  const f = fixture({ failCompleteWrite: true });
  await assert.rejects(f.run(), /could not be confirmed/);
  assert.equal(f.state().executions, 1);
  assert.equal(f.state().modelCalls, 1);
  assert.equal(f.state().rejectedBodies, 0);
  assert.ok(
    f.requests
      .filter(({ op }) => op.startsWith('recovery'))
      .every(({ body }) => !body.includes(marker)),
  );
  assert.ok(f.requests.every(({ op }) => op !== 'recovery-v2'));
});

void test('new worker retains the legacy start on coordinators without reference support', async () => {
  const f = fixture();
  await f.run();
  assert.equal(f.requests.filter(({ op }) => op === 'skill-start').length, 1);
  assert.equal(f.requests.filter(({ op }) => op === 'skill-start-v2').length, 0);
});
void test('negotiated skill intent sends only identity and never falls back after rollback or lost acknowledgement', async () => {
  const f = fixture({ skillStartVersion: 2, rejectSkillStart: true });
  await assert.rejects(f.run());
  assert.equal(f.state().executions, 0);
  assert.equal(f.requests.filter(({ op }) => op === 'skill-start-v2').length, 1);
  assert.equal(f.requests.filter(({ op }) => op === 'skill-start').length, 0);
});
void test('unknown skill intent version fails before any command reservation', async () => {
  const f = fixture({ skillStartVersion: 99 });
  await assert.rejects(f.run());
  assert.equal(f.state().executions, 0);
  assert.equal(f.requests.filter(({ op }) => op.startsWith('skill-start')).length, 0);
});
