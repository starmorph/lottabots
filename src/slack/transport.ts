import { isRecord } from '../../shared/contracts/validation.ts';
import type { SlackBlock } from './blocks.ts';
import type { SlackConfig } from './config.ts';
import { readJson } from '../connections/http.ts';
import { slackProfileImage } from './profile-photo.ts';
export type SlackTransport = {
  verify(): Promise<void>;
  send(channelId: string, threadTs: string, text: string, blocks?: SlackBlock[]): Promise<void>;
  photo(userId: string): Promise<Buffer | null>;
};
/** Slack rejected the request outright (`ok: false`), so nothing was posted. Only the error
 * code is kept, and only when it has Slack's documented shape. */
class SlackRejected extends Error {
  readonly code: string;
  constructor(code: unknown) {
    super('Slack request failed');
    this.code = typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : 'unknown';
  }
}
class SlackIdentityMismatch extends Error {
  constructor() {
    super('Slack installation identity mismatch');
  }
}
/** A loggable reason for a failed Slack call: Slack's own error code, never a body or message. */
export function slackFailureReason(error: unknown): string {
  if (error instanceof SlackRejected) return error.code;
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof SlackIdentityMismatch) return 'identity_mismatch';
  return 'request_failed';
}
const BLOCK_REJECTIONS = new Set([
  'invalid_blocks',
  'invalid_blocks_format',
  'msg_blocks_too_long',
]);
export function slackTransport(config: SlackConfig, fetchImpl = fetch): SlackTransport {
  let verified = false;
  async function call(method: string, value: Record<string, unknown>, read = false) {
    const url = new URL(`https://slack.com/api/${method}`);
    if (read)
      for (const [key, item] of Object.entries(value)) url.searchParams.set(key, String(item));
    const response = await fetchImpl(url, {
      method: read ? 'GET' : 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${config.botToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      ...(read ? {} : { body: JSON.stringify(value) }),
    });
    // Never surface Slack's body or request credentials through a task or browser error.
    if (!response.ok) throw new Error('Slack request failed');
    const result: unknown = await readJson(response, { maxBytes: 256_000 });
    if (!isRecord(result) || result.ok !== true)
      throw new SlackRejected(isRecord(result) ? result.error : undefined);
    return result;
  }
  const transport: SlackTransport = {
    async verify() {
      if (verified) return;
      const result = await call('auth.test', {});
      if (
        result.team_id !== config.teamId ||
        result.user_id !== config.botUserId ||
        typeof result.bot_id !== 'string'
      )
        throw new SlackIdentityMismatch();
      verified = true;
    },
    async send(channelId, threadTs, text, blocks) {
      if (!verified) throw new Error('Slack installation is not verified');
      const message = {
        channel: channelId,
        thread_ts: threadTs,
        // With blocks, `text` is only the notification and screen-reader fallback.
        text,
        mrkdwn: false,
        parse: 'none',
        unfurl_links: false,
        unfurl_media: false,
      };
      if (!blocks?.length) {
        await call('chat.postMessage', message);
        return;
      }
      try {
        await call('chat.postMessage', { ...message, blocks });
      } catch (error) {
        // A definite block rejection posted nothing, so plain text cannot duplicate the reply.
        if (!(error instanceof SlackRejected) || !BLOCK_REJECTIONS.has(error.code)) throw error;
        console.warn(`Slack rejected reply blocks (${error.code}); sending plain text`);
        await call('chat.postMessage', message);
      }
    },
    async photo(userId) {
      if (!/^[UW][A-Z0-9]+$/.test(userId)) return null;
      await transport.verify();
      const result = await call('users.info', { user: userId }, true);
      return slackProfileImage(result.user, userId, config.teamId, fetchImpl);
    },
  };
  return transport;
}
