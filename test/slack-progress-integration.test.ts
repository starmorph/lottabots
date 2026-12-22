import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { testTenancy } from './helpers/model-database.ts';
import { assignCompanyMembership } from '../src/tenancy/companies.ts';
import { createApp } from '../src/server.ts';
import { MultiplayerService } from '../src/multiplayer/service.ts';
import { DEFAULT_MULTIPLAYER_POLICY } from '../shared/contracts/multiplayer.ts';
import type { WorkspaceApp } from '../src/runtime-types.ts';
import type { SlackConfig } from '../src/slack/config.ts';
import { SlackService } from '../src/slack/service.ts';
import { type SlackConversation } from '../src/slack/repository.ts';
import { slackHash, type SlackMessage } from '../src/slack/events.ts';
import type { SlackTransport } from '../src/slack/transport.ts';

const config: SlackConfig = {
  signingSecret: 'fixture-signing-secret',
  appId: 'A123',
  teamId: 'T123',
  botUserId: 'U999',
  botToken: 'xoxb-fixture-token',
};
let sequence = 0;
function message(text: string, patch: Partial<SlackMessage> = {}): SlackMessage {
  const ts = `1795089600.${String(++sequence).padStart(6, '0')}`;
  const value = {
    teamId: 'T123',
    userId: 'U123',
    channelId: 'D123',
    ts,
    threadTs: ts,
    text,
    direct: true,
    mention: false,
    ...patch,
  };
  return { ...value, id: slackHash([value.teamId, value.channelId, value.ts]) };
}
async function fixture(t: TestContext) {
  const apps = new Map<string, WorkspaceApp>();
  t.after(async () => {
    for (const app of apps.values()) await app.close();
  });
  const f = await testTenancy(t, { legacyStarters: false });
  for (const scope of [f.a, f.b])
    await assignCompanyMembership(f.adminUrl, {
      schema: f.schema,
      ...scope,
      companyId: 'acme',
      companyName: 'Acme',
    });
  const multiplayer = new MultiplayerService(f.tenancy, async (scope) => {
    const previous = apps.get(scope.workspaceId);
    if (previous) return previous;
    const app = await createApp(
      {
        port: 0,
        seconds: 600,
        publicUrl: 'https://example.test',
        appUrl: 'https://example.test',
        bridgeSecret: 'b'.repeat(40),
        agentConfigured: true,
        managedReadiness: true,
        tenantScope: scope,
        routinesEnabled: false,
        agentPrewarmEnabled: false,
      },
      {
        dispatch: async () => {
          throw new Error('No live execution permitted');
        },
        terminate: async () => {},
        assertMembership: () => f.tenancy.assertMembership(scope),
        authorizeMultiplayerExecution: async (bot, task) => {
          await multiplayer.authorizeExecution(scope, bot, task);
          await service.authorizeExecution(scope, bot);
        },
      },
      f.tenancy.scopedStore(scope.workspaceId),
    );
    apps.set(scope.workspaceId, app);
    return app;
  });
  const statuses: Array<{ channelId: string; threadTs: string; status: string }> = [];
  let failProgress = false;
  const sent: Array<{ channel: string; thread: string; text: string }> = [];
  let uncertain = false,
    accepting = true;
  const transport: SlackTransport = {
    verify: async () => {},
    photo: async () => null,
    send: async (channel, thread, text) => {
      const rows = await f.A.query<{ status: string }>(
        "SELECT status FROM slack_outbox WHERE json->>'text'=$1",
        [text],
      );
      assert.ok(
        rows.some((row) => row.status === 'sending'),
        'claim commits before send',
      );
      sent.push({ channel, thread, text });
      if (uncertain) throw new Error('Unknown delivery');
    },
  };
  const service = new SlackService(
    f.tenancy,
    multiplayer,
    config,
    () => accepting,
    transport,
    async (target, status) => {
      statuses.push({ ...target, status });
      if (failProgress) throw Error('Slack unavailable');
    },
  );
  const owned = await f.A.createBot(
    { name: 'Atlas', instructions: 'OWNER PRIVATE INSTRUCTIONS', enabledTools: [] },
    'atlas',
  );
  await f.A.chat(owned.id, 'user', 'OWNER PRIVATE CHAT');
  const settings = await multiplayer.settings(f.a, owned.id);
  await multiplayer.policy(f.a, owned.id, {
    expectedRevision: settings.bot.policyRevision,
    policy: { ...DEFAULT_MULTIPLAYER_POLICY, sharedInstructions: 'SHARED INSTRUCTIONS' },
  });
  const link = await service.beginLink(f.a);
  await service.receive(message(`link ${link.code}`));
  await service.tick();
  sent.length = 0;
  await service.save(f.a, {
    version: 0,
    enabled: true,
    bots: [{ botId: owned.id, alias: 'atlas' }],
    defaultBotId: owned.id,
    channels: [{ channelId: 'C123', botId: owned.id }],
  });
  const conversation = async () =>
    (await f.A.query<SlackConversation>('SELECT * FROM slack_conversations ORDER BY id'))[0];
  const complete = async (text: string) => {
    const row = await conversation(),
      thread = await multiplayer.thread(f.a, row.thread_id),
      task = await f.A.task(thread.tasks.at(-1)!.id);
    await f.A.chat(task.botId, 'bot', text, { taskId: task.id });
    await f.A.saveTask({ ...task, status: 'completed', finishedAt: Date.now() });
    return task;
  };
  return {
    ...f,
    statuses,
    failProgress: () => {
      failProgress = true;
    },
    service,
    multiplayer,
    owned,
    sent,
    transport,
    conversation,
    complete,
    setUncertain: (value: boolean) => {
      uncertain = value;
    },
    stop: () => {
      accepting = false;
    },
  };
}

test('Slack progress follows only admitted tasks, clears cancelled work, and never suppresses final replies', async (t) => {
  const f = await fixture(t);
  await f.service.receive(message('private request', { userId: 'UOTHER' }));
  await f.service.tick();
  assert.equal(f.statuses.length, 0);
  const start = message('hello');
  await f.service.receive(start);
  await f.service.tick();
  assert.equal(f.statuses.at(-1)?.status, 'is waiting to start…');
  assert.equal(f.statuses.at(-1)?.threadTs, start.ts);
  const row = await f.conversation(),
    thread = await f.multiplayer.thread(f.a, row.thread_id);
  const task = await f.A.task(thread.tasks[0].id);
  await f.A.saveTask({
    ...task,
    status: 'running',
    partialReply: {
      id: `reply-${task.id}-0`,
      text: 'PRIVATE DRAFT',
      updatedAt: Date.now(),
      turn: 0,
      state: 'streaming',
    },
  });
  await f.service.tick();
  assert.equal(f.statuses.at(-1)?.status, 'is writing…');
  assert.doesNotMatch(JSON.stringify(f.statuses), /PRIVATE/);
  await f.A.saveTask({ ...task, status: 'cancelled', finishedAt: Date.now() });
  await f.service.tick();
  assert.equal(f.statuses.at(-1)?.status, '');
  assert.ok(f.sent.some((item) => item.text.includes('stopped before completion')));
  const second = message('hello again');
  await f.service.receive(second);
  f.failProgress();
  await f.service.tick();
  const secondRow = (
    await f.A.query<SlackConversation>('SELECT * FROM slack_conversations WHERE id<>$1', [row.id])
  )[0];
  const secondThread = await f.multiplayer.thread(f.a, secondRow.thread_id),
    secondTask = await f.A.task(secondThread.tasks[0].id);
  await f.A.chat(secondTask.botId, 'bot', 'Final answer survives status failure', {
    taskId: secondTask.id,
  });
  await f.A.saveTask({ ...secondTask, status: 'completed', finishedAt: Date.now() });
  await f.service.tick();
  assert.ok(f.sent.some((item) => item.text.includes('Final answer survives status failure')));
});
