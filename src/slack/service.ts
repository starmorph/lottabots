import {
  SlackProgress,
  slackProgressTransport,
  slackTaskProgress,
  type SlackProgressTransport,
} from './progress.ts';
import type { Authorization, BotRecord } from '../../shared/contracts/entities.ts';
import {
  defaultSlackPreferences,
  slackPreferences,
  type SlackSettings,
} from '../../shared/contracts/slack.ts';
import type { MultiplayerService } from '../multiplayer/service.ts';
import type { TenancyStore } from '../tenancy/store.ts';
import type { SlackConfig } from './config.ts';
import { slackReplyPages } from './blocks.ts';
import { slackHash, type SlackMessage } from './events.ts';
import {
  SlackRepository,
  assertSlackAuthority,
  authority,
  type SlackAccount,
  type SlackConversation,
  type SlackInbox,
  type SlackOutgoing,
} from './repository.ts';
import { slackTransport, type SlackTransport } from './transport.ts';

export class SlackService {
  readonly repository: SlackRepository;
  private readonly transport: SlackTransport | undefined;
  private readonly progress: SlackProgress;
  private working = false;
  private recovered = false;
  private readonly cursors = new Map<string, string>();
  private readonly rescan = new Set<string>();
  invalidate(id: string) {
    // A reply may have arrived on an already visited page during this pass.
    if (this.cursors.get(id)) this.rescan.add(id);
  }
  readonly tenancy: TenancyStore;
  readonly multiplayer: MultiplayerService;
  readonly config: SlackConfig | undefined;
  private readonly accepting: () => boolean;
  constructor(
    tenancy: TenancyStore,
    multiplayer: MultiplayerService,
    config: SlackConfig | undefined,
    accepting: () => boolean,
    transport?: SlackTransport,
    progressTransport?: SlackProgressTransport,
  ) {
    this.tenancy = tenancy;
    this.multiplayer = multiplayer;
    this.config = config;
    this.accepting = accepting;
    this.repository = new SlackRepository(tenancy);
    this.transport = transport ?? (config ? slackTransport(config) : undefined);
    this.progress = new SlackProgress(
      progressTransport ?? (!transport && config ? slackProgressTransport(config) : undefined),
      async () => {
        await this.transport?.verify();
      },
      accepting,
    );
  }
  private assertReady() {
    if (!this.config || !this.accepting()) throw new Error('Slack integration is unavailable');
  }
  private async botOptions(scope: Authorization) {
    const bots = [];
    for (const bot of await this.repository.store(scope).bots()) {
      if (bot.multiplayerExecution) continue;
      const publication = await this.multiplayer.ensureOwned(scope, bot.id);
      bots.push({
        id: bot.id,
        name: bot.name,
        sharedInstructions: publication.json.sharedInstructions,
      });
    }
    return bots;
  }
  async settings(scope: Authorization): Promise<SlackSettings> {
    const account = await this.repository.account(scope),
      config = this.config;
    return {
      configured: !!config,
      ...(config?.signIn ? { signIn: true } : {}),
      ...(config
        ? { appId: config.appId, teamId: config.teamId, botUserId: config.botUserId }
        : {}),
      linked: account
        ? { userId: account.slack_user_id, linkedAt: Number(account.linked_at) }
        : null,
      preferences: account?.preferences ?? defaultSlackPreferences(),
      bots: (await this.tenancy.companyIdentity(scope)) ? await this.botOptions(scope) : [],
      deliveries: await this.repository
        .store(scope)
        .query<{ id: string; status: string; createdAt: number }>(
          'SELECT id,status,created_at::float8 AS "createdAt" FROM slack_outbox ORDER BY created_at DESC,id LIMIT 20',
        ),
    };
  }
  async beginLink(scope: Authorization) {
    this.assertReady();
    return this.repository.beginLink(scope);
  }
  async save(scope: Authorization, value: unknown) {
    this.assertReady();
    const input = slackPreferences(value),
      store = this.repository.store(scope);
    return store.transaction(async () => {
      const account = await this.repository.account(scope);
      if (!account || input.version !== account.preferences.version)
        throw new Error('Slack settings changed. Reload before saving.');
      const available = new Set((await this.botOptions(scope)).map((bot) => bot.id));
      if (input.bots.some((bot) => !available.has(bot.botId)))
        throw new Error('Choose a bot from your account');
      const preferences = { ...input, version: input.version + 1 };
      await store.query('UPDATE slack_accounts SET preferences=$1 WHERE workspace_id=$2', [
        preferences,
        scope.workspaceId,
      ]);
      return preferences;
    });
  }
  async receive(message: SlackMessage) {
    this.assertReady();
    if (message.teamId !== this.config!.teamId) throw new Error('Wrong Slack installation');
    // Link messages are credentials: consume their hash, never retain their source text.
    if (/^link\s/i.test(message.text)) {
      await this.repository.finishLink(message);
      return;
    }
    const scope = await this.tenancy.resolveSlackIdentity(message.teamId, message.userId);
    if (!scope) return;
    const account = await this.repository.account(scope);
    if (!account || !account.preferences.enabled) return;
    // A channel mention starts a conversation in any channel the app is in; other channel
    // messages only continue an existing thread.
    if (
      !message.direct &&
      !message.mention &&
      !(await this.repository.conversation(scope, message))
    )
      return;
    await this.repository.retain(scope, account, message);
  }
  private allowed(account: SlackAccount, conversation: SlackConversation) {
    assertSlackAuthority(account, conversation.json);
    if (
      !account.preferences.enabled ||
      conversation.json.userId !== account.slack_user_id ||
      conversation.json.teamId !== account.team_id ||
      !account.preferences.bots.some((bot) => bot.botId === conversation.bot_id)
    )
      throw new Error('Slack conversation access changed');
  }
  /** Shared-bot guards call this before execution, tools, and recovery. */
  async authorizeExecution(scope: Authorization, bot: BotRecord) {
    if (!bot.multiplayerExecution) return;
    const [conversation] = await this.repository
      .store(scope)
      .query<SlackConversation>('SELECT * FROM slack_conversations WHERE thread_id=$1', [
        bot.multiplayerExecution.threadId,
      ]);
    if (!conversation) return;
    this.assertReady();
    const account = await this.repository.account(scope);
    if (!account) throw new Error('Slack account is disconnected');
    this.allowed(account, conversation);
  }
  private async reply(
    scope: Authorization,
    account: SlackAccount,
    message: SlackMessage,
    text: string,
  ) {
    await this.repository.outgoing(scope, `notice:${message.id}`, {
      ...authority(account),
      channelId: message.channelId,
      threadTs: message.threadTs,
      text,
    });
  }
  /** A named alias wins, then a channel's own default, then the account default. */
  private select(account: SlackAccount, message: SlackMessage) {
    const match = /^([a-z][a-z0-9-]{0,39})(?::|\s)\s*(.*)$/s.exec(message.text);
    const named = match && account.preferences.bots.find((bot) => bot.alias === match[1]);
    const channel = message.direct
      ? undefined
      : account.preferences.channels.find((item) => item.channelId === message.channelId);
    const botId = named?.botId ?? channel?.botId ?? account.preferences.defaultBotId;
    if (!botId || !account.preferences.bots.some((bot) => bot.botId === botId)) return null;
    const prompt = named && match ? match[2] : message.text;
    return prompt.trim() ? { botId, prompt } : null;
  }
  private async process(scope: Authorization, inbox: SlackInbox) {
    const store = this.repository.store(scope);
    await store.transaction(async () => {
      const [pending] = await store.query<SlackInbox>(
        "SELECT * FROM slack_inbox WHERE id=$1 AND status='pending' FOR UPDATE",
        [inbox.id],
      );
      if (!pending) return;
      this.assertReady();
      const account = await this.repository.account(scope);
      assertSlackAuthority(account, pending.json);
      if (!account || !account.preferences.enabled) throw new Error('Slack access disabled');
      const message = pending.json.message;
      let conversation = await this.repository.conversation(scope, message);
      if (!conversation && message.direct && /^(bots|help)$/i.test(message.text)) {
        const available = new Set((await this.botOptions(scope)).map((bot) => bot.id));
        const aliases = account.preferences.bots
          .filter((bot) => available.has(bot.botId))
          .map((bot) => bot.alias);
        await this.reply(
          scope,
          account,
          message,
          aliases.length
            ? `Your bots: ${aliases.join(', ')}. Start a new thread with “alias your request”. Replies in that thread stay with the same bot.`
            : 'Enable a bot in LottaBots Connections → Slack.',
        );
      } else if (conversation) {
        this.allowed(account, conversation);
        await this.multiplayer.message(scope, conversation.thread_id, {
          requestId: message.id,
          prompt: message.text,
          artifactIds: [],
        });
      } else {
        const selected = this.select(account, message);
        if (!selected) {
          await this.reply(
            scope,
            account,
            message,
            message.direct
              ? account.preferences.bots.length
                ? `Choose a bot by starting a new DM with “${account.preferences.bots[0].alias} your request”. Your aliases: ${account.preferences.bots.map((bot) => bot.alias).join(', ')}. To send messages without an alias, set a default bot in LottaBots Connections → Slack.`
                : 'Enable a bot in LottaBots Connections → Slack, then choose it as your default bot.'
              : account.preferences.bots.length
                ? `Choose a bot by mentioning the app with “${account.preferences.bots[0].alias} your request”. Your aliases: ${account.preferences.bots.map((bot) => bot.alias).join(', ')}. To send requests without an alias, set a default bot in LottaBots Connections → Slack.`
                : 'Enable a bot in LottaBots Connections → Slack, then choose it as your default bot.',
          );
        } else {
          await this.multiplayer.ensureOwned(scope, selected.botId);
          const thread = await this.multiplayer.createThread(scope, selected.botId, {
            requestId: `slack-${message.id}`,
            prompt: selected.prompt,
            title: `Slack ${message.direct ? 'DM' : message.channelId}: ${selected.prompt.slice(0, 60)}`,
            artifactIds: [],
          });
          conversation = {
            id: slackHash([message.teamId, message.channelId, message.threadTs]),
            workspace_id: scope.workspaceId,
            bot_id: selected.botId,
            thread_id: thread.id,
            json: {
              ...authority(account),
              channelId: message.channelId,
              threadTs: message.threadTs,
              userId: message.userId,
              teamId: message.teamId,
              direct: message.direct,
            },
          };
          await store.query(
            'INSERT INTO slack_conversations(id,workspace_id,thread_id,bot_id,json) VALUES($1,$2,$3,$4,$5)',
            [conversation.id, scope.workspaceId, thread.id, selected.botId, conversation.json],
          );
        }
      }
      await store.query("UPDATE slack_inbox SET status='accepted' WHERE id=$1", [inbox.id]);
    });
  }
  private async progressStatus(scope: Authorization, row: SlackConversation) {
    const account = await this.repository.account(scope);
    if (!account) throw new Error('Slack account unavailable');
    this.allowed(account, row);
    if (!(await this.multiplayer.thread(scope, row.thread_id)).canSend)
      throw new Error('Conversation access changed');
    const [task] = await this.repository
      .store(scope)
      .query<{ status: string; replyState: string | null; replyUpdatedAt: string | null }>(
        `SELECT t.json->>'status' AS status,t.json->'partialReply'->>'state' AS "replyState",
        t.json->'partialReply'->>'updatedAt' AS "replyUpdatedAt"
       FROM multiplayer_messages m JOIN slack_inbox i ON m.request_id=i.id OR m.request_id='slack-' || i.id
       JOIN tasks t ON t.id=m.task_id
       WHERE m.thread_id=$1 AND i.status='accepted' AND t.json->>'status' IN ('running','dispatching','queued')
       ORDER BY CASE t.json->>'status' WHEN 'running' THEN 0 WHEN 'dispatching' THEN 1 ELSE 2 END,t.created_at DESC,t.seq DESC LIMIT 1`,
        [row.thread_id],
      );
    return slackTaskProgress(task);
  }
  private async results(scope: Authorization) {
    const store = this.repository.store(scope);
    const rows = await store.query<SlackConversation>(
      'SELECT * FROM slack_conversations WHERE id>$1 ORDER BY id LIMIT 50',
      [this.cursors.get(scope.workspaceId) ?? ''],
    );
    this.cursors.set(scope.workspaceId, rows.length === 50 ? rows.at(-1)!.id : '');
    for (const row of rows) {
      try {
        await store.transaction(async () => {
          const account = await this.repository.account(scope);
          if (!account) return;
          this.allowed(account, row);
          const thread = await this.multiplayer.thread(scope, row.thread_id);
          if (!thread.canSend) return;
          const sourceTasks = new Set(
            (
              await store.query<{ task_id: string }>(
                `SELECT m.task_id FROM multiplayer_messages m JOIN slack_inbox i
             ON m.request_id=i.id OR m.request_id='slack-' || i.id
             WHERE m.thread_id=$1 AND i.status='accepted' AND m.task_id IS NOT NULL`,
                [row.thread_id],
              )
            ).map((item) => item.task_id),
          );
          for (const task of thread.tasks) {
            if (!sourceTasks.has(task.id)) continue;
            if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status))
              continue;
            const replies =
              task.status === 'completed'
                ? thread.messages
                    .filter((message) => message.taskId === task.id && message.kind === 'bot')
                    .map((message) => message.content)
                    .join('\n\n')
                : 'The task stopped before completion. Open this conversation in LottaBots to inspect it. It has not been retried.';
            const content =
              replies.trim() ||
              'The task completed. Open this conversation in LottaBots to inspect its result.';
            const points = Array.from(content),
              limited = points.length > 60000;
            const display = limited
              ? points.slice(0, 59500).join('') +
                '\n\nResponse preview ends here. Read the complete response in LottaBots.'
              : content;
            const groupId = slackHash([task.id, task.status, task.finishedAt]);
            // A reply's pages are enqueued together. Never re-page a group that already has rows,
            // even ones paged by an older format: a format change must not resend a delivered reply.
            const [enqueued] = await store.query<{ id: string }>(
              "SELECT id FROM slack_outbox WHERE json->>'groupId'=$1 LIMIT 1",
              [groupId],
            );
            if (enqueued) continue;
            const pages = slackReplyPages(thread.bot.name, display);
            for (const [page, { text, blocks }] of pages.entries()) {
              await this.repository.outgoing(
                scope,
                `reply:${groupId}:${String(page).padStart(6, '0')}`,
                {
                  ...authority(account),
                  conversationId: row.id,
                  groupId,
                  page,
                  channelId: row.json.channelId,
                  threadTs: row.json.threadTs,
                  text,
                  blocks,
                },
              );
            }
          }
        });
      } catch {
        /* Revocation stops delivery without copying private content. */
      }
    }
    return rows;
  }
  private async send(scope: Authorization) {
    const store = this.repository.store(scope);
    const rows = await store.query<SlackOutgoing>(
      `SELECT o.* FROM slack_outbox o WHERE o.status='pending' AND NOT EXISTS (
        SELECT 1 FROM slack_outbox earlier WHERE earlier.json->>'groupId'=o.json->>'groupId'
        AND (earlier.json->>'page')::integer < (o.json->>'page')::integer AND earlier.status <> 'sent'
      ) ORDER BY created_at,id LIMIT 1`,
    );
    for (const outgoing of rows) {
      if (!this.accepting()) return;
      let claimed = false;
      try {
        await this.transport!.verify();
        claimed = await store.transaction(async () => {
          const account = await this.repository.account(scope);
          assertSlackAuthority(account, outgoing.json);
          if (outgoing.json.conversationId) {
            const [conversation] = await store.query<SlackConversation>(
              'SELECT * FROM slack_conversations WHERE id=$1',
              [outgoing.json.conversationId],
            );
            if (!account || !conversation) throw new Error('Slack conversation unavailable');
            this.allowed(account, conversation);
            if (!(await this.multiplayer.thread(scope, conversation.thread_id)).canSend)
              throw new Error('Conversation access changed');
          }
          if (!this.accepting()) return false;
          const changed = await store.query<{ id: string }>(
            "UPDATE slack_outbox SET status='sending' WHERE id=$1 AND status='pending' RETURNING id",
            [outgoing.id],
          );
          return changed.length === 1;
        });
        if (!claimed) continue;
        // Claim is committed before the network call. Uncertain sends are never replayed.
        await this.tenancy.assertMembership(scope);
        const account = await this.repository.account(scope);
        assertSlackAuthority(account, outgoing.json);
        if (outgoing.json.conversationId) {
          const [conversation] = await store.query<SlackConversation>(
            'SELECT * FROM slack_conversations WHERE id=$1',
            [outgoing.json.conversationId],
          );
          if (!account || !conversation) throw new Error('Slack conversation unavailable');
          this.allowed(account, conversation);
          if (!(await this.multiplayer.thread(scope, conversation.thread_id)).canSend)
            throw new Error('Conversation access changed');
        }
        if (!this.accepting()) throw new Error('App is stopping');
        await this.transport!.send(
          outgoing.json.channelId,
          outgoing.json.threadTs,
          outgoing.json.text,
          outgoing.json.blocks,
        );
        await store.query(
          "UPDATE slack_outbox SET status='sent' WHERE id=$1 AND status='sending'",
          [outgoing.id],
        );
      } catch {
        await store.query(
          "UPDATE slack_outbox SET status=$2 WHERE id=$1 AND status IN ('pending','sending')",
          [outgoing.id, claimed ? 'uncertain' : 'blocked'],
        );
        break;
      }
    }
  }
  private async tickWorkspace(scope: Authorization) {
    const store = this.repository.store(scope);
    const [work] = await store.query<{ pending: boolean; conversations: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM slack_inbox WHERE status='pending')
          OR EXISTS (SELECT 1 FROM slack_outbox WHERE status='pending') AS pending,
        EXISTS (SELECT 1 FROM slack_conversations) AS conversations`,
    );
    if (!work.pending && !work.conversations) return null;
    for (const row of await store.query<SlackInbox>(
      "SELECT * FROM slack_inbox WHERE status='pending' ORDER BY created_at,id LIMIT 10",
    )) {
      if (!this.accepting()) return true;
      try {
        await this.process(scope, row);
      } catch {
        await store.transaction(async () => {
          await store.query(
            "UPDATE slack_inbox SET status='failed' WHERE id=$1 AND status='pending'",
            [row.id],
          );
          const account = await this.repository.account(scope);
          if (
            account &&
            account.preferences.enabled &&
            account.link_id === row.json.linkId &&
            account.preferences.version === row.json.version
          )
            await this.reply(
              scope,
              account,
              row.json.message,
              'This request could not be started. Check your bot’s sharing settings and Slack settings in LottaBots, then start a new Slack thread.',
            );
        });
      }
    }
    const conversations = await this.results(scope);
    await this.send(scope);
    for (const row of conversations)
      await this.progress.update(`${scope.workspaceId}:${row.id}`, row.json, () =>
        this.progressStatus(scope, row),
      );

    // A historical thread alone should not keep polling. Check results once
    // after each change and keep paging and refreshing progress for live work.
    if (
      this.cursors.get(scope.workspaceId) ||
      this.rescan.delete(scope.workspaceId) ||
      work.pending
    )
      return true;
    const [tasks] = await store.query<{ live: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM tasks WHERE json->>'status' IN ('queued','dispatching','running')) AS live",
    );
    return tasks.live ? true : null;
  }
  async tick(targets?: Authorization[]) {
    const again: string[] = [];
    if (!this.config || !this.accepting() || this.working) return again;
    this.working = true;
    this.progress.beginTick();
    try {
      const scopes =
        this.recovered && targets ? targets : await this.tenancy.listActiveWorkspaces();
      if (!this.recovered) {
        for (const scope of scopes)
          await this.repository
            .store(scope)
            .query("UPDATE slack_outbox SET status='uncertain' WHERE status='sending'");
        this.recovered = true;
      }
      for (const scope of scopes) {
        if (!this.accepting()) break;
        try {
          if (await this.tickWorkspace(scope)) again.push(scope.workspaceId);
        } catch {
          again.push(scope.workspaceId);
          /* Isolate unavailable workspaces; never expose their data. */
        }
      }
    } finally {
      this.working = false;
    }
    return again;
  }
}
