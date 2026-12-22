import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SlackProgress,
  slackTaskProgress,
  slackProgressTransport,
  type SlackProgressStatus,
} from '../src/slack/progress.ts';
const target = { channelId: 'D123', threadTs: '123.456' };
test('Slack progress reflects current work and stops claiming writing after streaming expires', () => {
  const task = { status: 'running', replyState: 'streaming', replyUpdatedAt: '1000' };
  assert.equal(slackTaskProgress({ ...task, status: 'queued' }, 2000), 'is waiting to start…');
  assert.equal(slackTaskProgress({ ...task, status: 'dispatching' }, 2000), 'is getting ready…');
  assert.equal(slackTaskProgress(task, 2000), 'is writing…');
  assert.equal(slackTaskProgress(task, 31000), 'is working…');
  assert.equal(slackTaskProgress({ ...task, replyState: 'complete' }, 2000), 'is working…');
  for (const status of ['completed', 'failed', 'cancelled', 'interrupted'])
    assert.equal(slackTaskProgress({ ...task, status }, 2000), '');
});
test('status refreshes are bounded, reauthorize after verification, and clear on revocation', async () => {
  let now = 1000,
    allowed = true,
    accepting = true,
    revokeDuringVerify = false;
  const sent: SlackProgressStatus[] = [];
  const progress = new SlackProgress(
    async (_, status) => {
      sent.push(status);
    },
    async () => {
      if (revokeDuringVerify) allowed = false;
    },
    () => accepting,
    () => now,
  );
  const read = async (): Promise<SlackProgressStatus> => {
    if (!allowed) throw Error('revoked');
    return 'is working…';
  };
  const tick = async () => {
    progress.beginTick();
    await progress.update('one', target, read);
  };
  await tick();
  await tick();
  assert.deepEqual(sent, ['is working…']);
  now += 45000;
  await tick();
  assert.equal(sent.length, 2);
  now += 45000;
  revokeDuringVerify = true;
  await tick();
  assert.equal(sent.at(-1), '');
  await tick();
  assert.equal(sent.length, 3);
  allowed = true;
  accepting = false;
  await tick();
  assert.equal(sent.length, 3);
});
test('progress failures are contained, fresh updates back off, and four calls bound each tick', async () => {
  let now = 1000,
    count = 0;
  const progress = new SlackProgress(
    async () => {
      count++;
      throw Error('unknown response');
    },
    async () => {},
    () => true,
    () => now,
  );
  progress.beginTick();
  for (let i = 0; i < 10; i++) await progress.update(String(i), target, async () => 'is working…');
  assert.equal(count, 4);
  progress.beginTick();
  await progress.update('0', target, async () => 'is writing…');
  assert.equal(count, 4);
  now += 60000;
  progress.beginTick();
  await progress.update('0', target, async () => 'is writing…');
  assert.equal(count, 5);
  progress.beginTick();
  await progress.update('0', target, async () => '');
  assert.equal(count, 6, 'terminal state clears even after an uncertain update');
});
test('Slack status transport sends only the target and generic status and sanitizes errors', async () => {
  const requests: unknown[] = [];
  const config = {
    signingSecret: 'secret',
    appId: 'A123',
    teamId: 'T123',
    botUserId: 'U123',
    botToken: 'xoxb-secret',
  };
  const transport = slackProgressTransport(config, async (url, options) => {
    assert.equal(String(url), 'https://slack.com/api/assistant.threads.setStatus');
    assert.equal(options?.method, 'POST');
    assert.equal(options?.redirect, 'error');
    assert.equal(typeof options?.body, 'string');
    requests.push(JSON.parse(String(options?.body)));
    return Response.json({ ok: true });
  });
  await transport(target, 'is writing…');
  await transport(target, '');
  assert.deepEqual(requests, [
    { channel_id: 'D123', thread_ts: '123.456', status: 'is writing…' },
    { channel_id: 'D123', thread_ts: '123.456', status: '' },
  ]);
  const rejected = slackProgressTransport(config, async () =>
    Response.json({ ok: false, error: 'xoxb-secret' }),
  );
  await assert.rejects(rejected(target, 'is working…'), { message: 'Slack progress unavailable' });
});

test('Slack status rejections log only Slack error codes and HTTP statuses', async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => warnings.push(line));
  const config = {
    signingSecret: 'secret',
    appId: 'A123',
    teamId: 'T123',
    botUserId: 'U123',
    botToken: 'xoxb-secret',
  };
  for (const response of [
    Response.json({ ok: false, error: 'missing_scope' }),
    Response.json({ ok: false, error: 'xoxb-secret' }),
    new Response('nope', { status: 503 }),
  ])
    await assert.rejects(
      slackProgressTransport(config, async () => response)(target, 'is working…'),
      { message: 'Slack progress unavailable' },
    );
  assert.deepEqual(warnings, [
    'Slack progress rejected: missing_scope',
    'Slack progress rejected: unknown',
    'Slack progress rejected: HTTP 503',
  ]);
});
