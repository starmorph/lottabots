import type { SlackBlock } from './blocks.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Authorization } from '../../shared/contracts/entities.ts';
import { defaultSlackPreferences, type SlackPreferences } from '../../shared/contracts/slack.ts';
import type { TenancyStore } from '../tenancy/store.ts';
import type { SlackMessage } from './events.ts';
import { slackHash } from './events.ts';

export type SlackAccount = {
  workspace_id: string;
  user_id: string;
  authorization_version: number;
  team_id: string;
  slack_user_id: string;
  link_id: string;
  linked_at: string;
  preferences: SlackPreferences;
};
export type SlackAuthority = { linkId: string; version: number };
export type SlackConversation = {
  id: string;
  workspace_id: string;
  thread_id: string;
  bot_id: string;
  json: SlackAuthority & {
    channelId: string;
    threadTs: string;
    userId: string;
    teamId: string;
    direct: boolean;
  };
};
export type SlackInbox = {
  id: string;
  status: string;
  json: SlackAuthority & { message: SlackMessage };
};
export type SlackOutgoing = {
  id: string;
  status: string;
  json: SlackAuthority & {
    channelId: string;
    threadTs: string;
    text: string;
    /** Block Kit content; `text` stays as the notification fallback. Older rows have none. */
    blocks?: SlackBlock[];
    conversationId?: string;
    groupId?: string;
    page?: number;
  };
};
export const authority = (account: SlackAccount): SlackAuthority => ({
  linkId: account.link_id,
  version: account.preferences.version,
});
export function assertSlackAuthority(account: SlackAccount | null, expected: SlackAuthority) {
  if (
    !account ||
    account.link_id !== expected.linkId ||
    account.preferences.version !== expected.version
  )
    throw new Error('Slack access changed');
}
/** The Slack identity or Bot Hub account is already linked; nothing was written. */
export class SlackLinkConflict extends Error {
  readonly kind: 'already_linked' | 'in_use';
  constructor(kind: 'already_linked' | 'in_use') {
    super(
      kind === 'already_linked'
        ? 'Slack account is already linked'
        : 'This Slack account is linked to another LottaBots account',
    );
    this.kind = kind;
  }
}
const uniqueViolation = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
export class SlackRepository {
  readonly tenancy: TenancyStore;
  constructor(tenancy: TenancyStore) {
    this.tenancy = tenancy;
  }
  store(scope: Authorization) {
    return this.tenancy.scopedStore(scope.workspaceId);
  }
  async account(scope: Authorization): Promise<SlackAccount | null> {
    await this.tenancy.assertMembership(scope);
    const [row] = await this.store(scope).query<SlackAccount>(
      'SELECT * FROM slack_accounts WHERE user_id=$1 AND authorization_version=$2',
      [scope.userId, scope.authorizationVersion],
    );
    return row ?? null;
  }
  async beginLink(scope: Authorization) {
    return this.store(scope).transaction(async () => {
      await this.tenancy.assertMembership(scope);
      if (await this.account(scope))
        throw new Error('Disconnect the current Slack account before linking another');
      const code = `rbs_${scope.workspaceId.slice(3)}_${randomBytes(32).toString('hex')}`;
      const expiresAt = Date.now() + 10 * 60000;
      await this.store(scope).query(
        `INSERT INTO slack_link_codes(workspace_id,user_id,authorization_version,digest,expires_at)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id) DO UPDATE SET user_id=$2,authorization_version=$3,digest=$4,expires_at=$5`,
        [scope.workspaceId, scope.userId, scope.authorizationVersion, slackHash(code), expiresAt],
      );
      return { code, expiresAt };
    });
  }
  async finishLink(message: SlackMessage): Promise<Authorization | null> {
    if (!message.direct) return null;
    const match = /^link (rbs_([a-f0-9-]{36})_[a-f0-9]{64})$/.exec(message.text);
    if (!match) return null;
    const workspaceId = `ws_${match[2]}`;
    return this.tenancy.transaction(workspaceId, async () => {
      const [code] = await this.tenancy.query<{ user_id: string; authorization_version: number }>(
        workspaceId,
        'SELECT user_id,authorization_version FROM slack_link_codes WHERE digest=$1 AND expires_at>$2 FOR UPDATE',
        [slackHash(match[1]), Date.now()],
      );
      if (!code) return null;
      const scope = {
        workspaceId,
        userId: code.user_id,
        authorizationVersion: code.authorization_version,
      };
      const account = await this.#writeLink(scope, message.teamId, message.userId);
      await this.outgoing(scope, `link:${message.id}`, {
        ...authority(account),
        channelId: message.channelId,
        threadTs: message.threadTs,
        text: 'Slack is linked to your LottaBots account. Choose your bots and channel defaults in LottaBots Connections → Slack.',
      });
      return scope;
    });
  }
  /** Links the Slack identity Slack confirmed through Sign in with Slack. */
  async linkAccount(scope: Authorization, teamId: string, slackUserId: string) {
    return this.store(scope).transaction(() => this.#writeLink(scope, teamId, slackUserId));
  }
  /** Runs inside the caller's workspace transaction. */
  async #writeLink(scope: Authorization, teamId: string, slackUserId: string) {
    await this.tenancy.assertMembership(scope);
    if (await this.account(scope)) throw new SlackLinkConflict('already_linked');
    // Revoked authorization versions may leave a stale row, but never replace a live link.
    await this.store(scope).query('DELETE FROM slack_accounts WHERE workspace_id=$1', [
      scope.workspaceId,
    ]);
    try {
      await this.store(scope).query(
        `INSERT INTO slack_accounts(workspace_id,user_id,authorization_version,team_id,slack_user_id,link_id,linked_at,preferences)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          scope.workspaceId,
          scope.userId,
          scope.authorizationVersion,
          teamId,
          slackUserId,
          randomUUID(),
          Date.now(),
          defaultSlackPreferences(),
        ],
      );
    } catch (error) {
      if (uniqueViolation(error)) throw new SlackLinkConflict('in_use');
      throw error;
    }
    // A pending DM code is moot once linked.
    await this.store(scope).query('DELETE FROM slack_link_codes WHERE workspace_id=$1', [
      scope.workspaceId,
    ]);
    const account = await this.account(scope);
    if (!account) throw new Error('Slack link unavailable');
    return account;
  }
  async unlink(scope: Authorization) {
    return this.store(scope).transaction(async () => {
      await this.tenancy.assertMembership(scope);
      await this.store(scope).query('DELETE FROM slack_link_codes WHERE workspace_id=$1', [
        scope.workspaceId,
      ]);
      await this.store(scope).query('DELETE FROM slack_accounts WHERE workspace_id=$1', [
        scope.workspaceId,
      ]);
      await this.store(scope).query(
        "UPDATE slack_inbox SET status='revoked' WHERE status='pending'",
      );
      await this.store(scope).query(
        "UPDATE slack_outbox SET status='revoked' WHERE status='pending'",
      );
      // Conversation authority remains as a tombstone to fence existing workers and recovery.
    });
  }
  async conversation(scope: Authorization, message: SlackMessage) {
    return (
      (
        await this.store(scope).query<SlackConversation>(
          'SELECT * FROM slack_conversations WHERE id=$1',
          [slackHash([message.teamId, message.channelId, message.threadTs])],
        )
      )[0] ?? null
    );
  }
  async retain(scope: Authorization, account: SlackAccount, message: SlackMessage) {
    return this.store(scope).transaction(async () => {
      const current = await this.account(scope);
      assertSlackAuthority(current, authority(account));
      const digest = slackHash(message);
      const [prior] = await this.store(scope).query<{ digest: string }>(
        'SELECT digest FROM slack_inbox WHERE id=$1',
        [message.id],
      );
      if (prior) {
        if (prior.digest !== digest) throw new Error('Slack delivery changed');
        return;
      }
      const [{ count }] = await this.store(scope).query<{ count: number }>(
        "SELECT count(*)::integer AS count FROM slack_inbox WHERE status='pending'",
      );
      if (count >= 100) throw new Error('Slack queue is full');
      await this.store(scope).query(
        "INSERT INTO slack_inbox(id,workspace_id,digest,status,created_at,json) VALUES($1,$2,$3,'pending',$4,$5)",
        [message.id, scope.workspaceId, digest, Date.now(), { ...authority(account), message }],
      );
    });
  }
  async outgoing(scope: Authorization, id: string, value: SlackOutgoing['json']) {
    await this.store(scope).query(
      "INSERT INTO slack_outbox(id,workspace_id,status,created_at,json) VALUES($1,$2,'pending',$3,$4) ON CONFLICT(id) DO NOTHING",
      [id, scope.workspaceId, Date.now(), value],
    );
  }
}
