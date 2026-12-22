import { initializeLegacyStarterFixture } from './helpers/legacy-starters.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Store } from '../src/store.ts';
import { Lab } from '../src/lab.ts';
import { encodeResult } from '../shared/contracts/result-outbox.ts';
import { record } from '../shared/contracts/validation.ts';

async function fixture(t: TestContext, captureComplete?: boolean) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL required');
  const schema = `test_command_output_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const store = await Store.open(url, { schema });
  await initializeLegacyStarterFixture(store);
  let authorized = true;
  const dispatched: string[] = [];
  const lab = await Lab.open(
    store,
    {
      agentConfigured: true,
      seconds: 900,
      port: 0,
      publicUrl: 'https://example.test',
      bridgeSecret: 'fixture',
      durableResultStorage: true,
    },
    {
      dispatch: async (name) => {
        dispatched.push(name);
        return randomUUID();
      },
      terminate: async () => {},
      assertMembership: async () => {
        if (!authorized) throw new Error('Membership revoked');
      },
    },
  );
  t.after(async () => {
    authorized = true;
    try {
      await lab.close();
    } finally {
      await store.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
  const bot = await store.createBot(
    { name: 'Output fixture', enabledTools: ['skills_run'] },
    randomUUID(),
  );
  const claim = async (botId: string) => {
    const submitted = await lab.submit(botId, 'Inspect saved output');
    await lab.pump(botId);
    const task = await store.task(submitted.id);
    assert.ok(task.attemptId);
    const identity: { attemptId: string; executionId: string } = {
      attemptId: task.attemptId,
      executionId: randomUUID(),
    };
    await lab.claimRun(task.id, identity);
    return { task, identity };
  };
  const source = await claim(bot.id);
  const callId = 'original-command';
  await lab.skillStart(source.task.id, {
    ...source.identity,
    callId,
    name: 'run_command',
    args: { command: 'inspect repository' },
  });
  await lab.requestWorkspace(source.task.id, {
    ...source.identity,
    callId,
    reason: 'Original command',
  });
  const session = lab.desktop(bot.id);
  assert.ok(session);
  session.workspaceReady = true;
  session.sandboxId = 'test-output-sandbox';
  const prepared = await lab.skillInput(source.task.id, {
    ...source.identity,
    callId,
    resultStorageVersion: 1,
  });
  assert.ok(prepared.resultReservation);
  const resultId = prepared.resultReservation.id;
  const stdout = 'HEAD🙂\n' + 'ab😀\n'.repeat(7000) + 'TAIL🚀';
  const stderr = 'ERR🚧\n' + 'xy⚠️\n'.repeat(3500) + 'END_ERROR';
  const outputCapture =
    captureComplete === undefined
      ? undefined
      : {
          complete: captureComplete,
          ...(captureComplete ? {} : { reason: 'output_limit' }),
          stdoutBytes: Buffer.byteLength(stdout) + (captureComplete ? 0 : 100),
          stderrBytes: Buffer.byteLength(stderr),
          capturedStdoutBytes: Buffer.byteLength(stdout),
          capturedStderrBytes: Buffer.byteLength(stderr),
          limitBytes: 1_000_000,
        };
  const encoded = encodeResult({
    stdout,
    stderr,
    exitCode: 1,
    error: 'Original command failed',
    ...(outputCapture ? { outputCapture } : {}),
  });
  const digest = createHash('sha256').update(encoded).digest('hex');
  await store.query(
    'UPDATE result_outbox SET payload=$2,digest=$3,ready_at=clock_timestamp() WHERE id=$1',
    [resultId, encoded, digest],
  );
  const acknowledged = await lab.skillResult(source.task.id, {
    ...source.identity,
    callId,
    resultId,
    digest,
  });
  await lab.finishRun(source.task.id, {
    ...source.identity,
    error: true,
    text: 'Original command failed',
  });
  await lab.stop(session, false);
  const savedBot = await store.bot(bot.id);
  await store.saveBot({
    ...savedBot,
    enabledTools: [],
    toolPolicyRevision: savedBot.toolPolicyRevision + 1,
  });
  const followup = await claim(bot.id);
  const reference = { taskId: source.task.id, resultId, digest };
  const read = async (args: Record<string, unknown> = {}, identity = followup.identity) =>
    record(
      await lab.taskTool(followup.task.id, {
        ...identity,
        callId: randomUUID(),
        name: 'read_command_output',
        args: { taskId: source.task.id, resultId, stream: 'stdout', ...args },
      }),
    );
  return {
    store,
    lab,
    bot,
    source,
    followup,
    session,
    claim,
    read,
    reference,
    stdout,
    stderr,
    acknowledged,
    outputCapture,
    dispatched,
    revoke: () => {
      authorized = false;
    },
  };
}

void test('a command-disabled follow-up reads every Unicode output character after the failed source sandbox stops', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.store.task(f.source.task.id)).status, 'failed');
  assert.equal(
    (await f.store.skillOperation(f.source.task.id, 'original-command')).status,
    'failed',
  );
  assert.equal(f.session.stopped, true);
  assert.deepEqual((await f.store.bot(f.bot.id)).enabledTools, []);
  await assert.rejects(
    f.lab.skillStart(f.followup.task.id, {
      ...f.followup.identity,
      callId: 'forbidden-command',
      name: 'run_command',
      args: { command: 'must not execute' },
    }),
    /disabled|permission|enabled|allowed/i,
  );
  const dispatches = [...f.dispatched],
    sessions = f.lab.sessions.size;
  const preview = record(f.acknowledged.result);
  assert.deepEqual(preview.outputReference, f.reference);
  assert.ok(typeof preview.stdout === 'string' && Array.from(preview.stdout).length <= 12000);
  assert.equal(JSON.stringify(preview).includes('TAIL🚀'), false);
  for (const [stream, expected] of [
    ['stdout', f.stdout],
    ['stderr', f.stderr],
  ] as const) {
    let offset = 0,
      combined = '',
      pages = 0;
    while (true) {
      const page = await f.read({ stream, offset, limit: 12000 });
      assert.equal(page.taskId, f.reference.taskId);
      assert.equal(page.resultId, f.reference.resultId);
      assert.equal(page.digest, f.reference.digest);
      assert.equal(page.stream, stream);
      assert.equal(page.offset, offset);
      assert.equal(page.captureComplete, null);
      assert.equal(page.totalChars, Array.from(expected).length);
      assert.equal(page.offsetUnit, 'unicode_code_points');
      assert.equal(typeof page.text, 'string');
      const text = String(page.text);
      assert.ok(Array.from(text).length <= 12000);
      assert.equal(
        text,
        Array.from(expected)
          .slice(offset, offset + 12000)
          .join(''),
      );
      combined += text;
      pages += 1;
      if (page.nextOffset === null) break;
      assert.equal(typeof page.nextOffset, 'number');
      assert.equal(page.nextOffset, offset + Array.from(text).length);
      offset = Number(page.nextOffset);
      assert.ok(pages < 10);
    }
    assert.ok(pages >= 2);
    assert.equal(combined, expected);
  }
  const middle = await f.read({ offset: 11999, limit: 8 });
  assert.equal(middle.text, Array.from(f.stdout).slice(11999, 12007).join(''));
  assert.deepEqual(f.dispatched, dispatches);
  assert.equal(f.lab.sessions.size, sessions);
  assert.equal((await f.store.task(f.followup.task.id)).sessionId, null);
  assert.equal((await f.store.task(f.followup.task.id)).workspaceRequest, undefined);
  for (let index = 0; index < 35; index++)
    await f.store.chat(f.bot.id, 'system', `Later unrelated message ${index}`);
  const context = await f.lab.taskContext(f.followup.task.id, f.followup.identity);
  assert.equal(context.history.length, 30);
  assert.equal(JSON.stringify(context.history).includes(f.reference.resultId), false);
  assert.deepEqual(context.recentCommandResults, [{ ...f.reference, callId: 'original-command' }]);
  assert.equal(JSON.stringify(context.recentCommandResults).includes('TAIL🚀'), false);
});

void test('saved capture metadata distinguishes complete output from explicitly incomplete capture', async (t) => {
  for (const complete of [true, false])
    await t.test(String(complete), async (subtest) => {
      const f = await fixture(subtest, complete);
      const page = await f.read({ offset: Array.from(f.stdout).length - 5, limit: 5 });
      assert.equal(page.captureComplete, complete);
      assert.deepEqual(page.outputCapture, f.outputCapture);
      assert.equal(page.nextOffset, null);
      assert.equal(page.text, 'TAIL🚀');
      const preview = record(f.acknowledged.result);
      assert.deepEqual(preview.outputCapture, f.outputCapture);
      assert.deepEqual(preview.outputReference, f.reference);
    });
});

void test('saved command output rejects cross-bot, mismatched references, stale workers and revoked membership', async (t) => {
  const f = await fixture(t);
  const foreign = await f.store.createBot(
    { name: 'Foreign reader', enabledTools: [] },
    randomUUID(),
  );
  const foreignTask = await f.claim(foreign.id);
  await assert.rejects(
    f.lab.taskTool(foreignTask.task.id, {
      ...foreignTask.identity,
      callId: randomUUID(),
      name: 'read_command_output',
      args: { ...f.reference, stream: 'stdout' },
    }),
  );
  await assert.rejects(f.read({ taskId: f.followup.task.id }));
  await assert.rejects(f.read({ resultId: randomUUID() }));
  await assert.rejects(
    f.read({}, { ...f.followup.identity, executionId: 'stale-worker' }),
    /no longer owns/,
  );
  const task = await f.store.task(f.followup.task.id);
  await f.store.saveTask({
    ...task,
    authorization: { userId: 'foreign', workspaceId: 'foreign', authorizationVersion: 1 },
  });
  await assert.rejects(f.read(), /authorization|scope|unavailable|workspace/i);
  await f.store.saveTask(task);
  f.revoke();
  await assert.rejects(f.read(), /Membership revoked/);
});

void test('saved output cursor validation rejects invalid streams, offsets and limits', async (t) => {
  const f = await fixture(t);
  for (const args of [
    { offset: -1 },
    { offset: 1.5 },
    { offset: '1' },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { offset: Array.from(f.stdout).length + 1 },
    { limit: 0 },
    { limit: -1 },
    { limit: 1.5 },
    { limit: 12001 },
    { limit: '100' },
    { stream: 'combined' },
    { stream: '' },
    { taskId: '' },
    { resultId: 'invalid' },
  ])
    await assert.rejects(f.read(args), JSON.stringify(args));
  const tail = await f.read({ offset: Array.from(f.stdout).length, limit: 10 });
  assert.equal(tail.text, '');
  assert.equal(tail.nextOffset, null);
  assert.equal(tail.captureComplete, null);
});
