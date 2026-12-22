import { createHmac, timingSafeEqual, createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { SlackConfig } from './config.ts';

export type SlackMessage = {
  id: string;
  teamId: string;
  userId: string;
  channelId: string;
  ts: string;
  threadTs: string;
  text: string;
  direct: boolean;
  mention: boolean;
};
export const slackHash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function slackEvent(
  raw: Buffer,
  headers: IncomingHttpHeaders,
  config: SlackConfig,
  now = Date.now(),
): { challenge: string } | { message: SlackMessage } | null {
  const timestamp = headers['x-slack-request-timestamp'],
    signature = headers['x-slack-signature'];
  if (
    raw.length > 64000 ||
    typeof timestamp !== 'string' ||
    !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(now - Number(timestamp) * 1000) > 300000 ||
    typeof signature !== 'string' ||
    !/^v0=[a-f0-9]{64}$/.test(signature)
  )
    throw new Error('Invalid Slack request');
  const expected = createHmac('sha256', config.signingSecret)
    .update(`v0:${timestamp}:`)
    .update(raw)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex')))
    throw new Error('Invalid Slack request');
  const envelope: unknown = JSON.parse(raw.toString('utf8'));
  if (!isRecord(envelope)) throw new Error('Invalid Slack event');
  if (envelope.type === 'url_verification') {
    if (
      typeof envelope.challenge !== 'string' ||
      !envelope.challenge ||
      envelope.challenge.length > 256
    )
      throw new Error('Invalid Slack challenge');
    return { challenge: envelope.challenge };
  }
  if (envelope.api_app_id !== config.appId || envelope.team_id !== config.teamId)
    throw new Error('Wrong Slack installation');
  if (envelope.type !== 'event_callback' || !isRecord(envelope.event)) return null;
  const event = envelope.event;
  if (
    !['app_mention', 'message'].includes(String(event.type)) ||
    event.subtype !== undefined ||
    event.bot_id !== undefined ||
    event.hidden === true ||
    event.user === config.botUserId
  )
    return null;
  if (
    typeof event.user !== 'string' ||
    !/^[UW][A-Z0-9]{1,63}$/.test(event.user) ||
    typeof event.channel !== 'string' ||
    !/^[CDG][A-Z0-9]{1,63}$/.test(event.channel) ||
    typeof event.text !== 'string' ||
    event.text.length > 8000 ||
    typeof event.ts !== 'string' ||
    !/^\d{1,12}\.\d{1,6}$/.test(event.ts) ||
    (event.thread_ts !== undefined &&
      (typeof event.thread_ts !== 'string' || !/^\d{1,12}\.\d{1,6}$/.test(event.thread_ts)))
  )
    throw new Error('Invalid Slack message');
  const direct = event.channel.startsWith('D'),
    mention = event.type === 'app_mention';
  // Slack can deliver the same mention through both subscriptions. Only accept app_mention.
  if (!direct && event.type === 'message' && event.text.includes(`<@${config.botUserId}>`))
    return null;
  const text = event.text.replaceAll(`<@${config.botUserId}>`, '').trim();
  if (!text) return null;
  return {
    message: {
      id: slackHash([config.teamId, event.channel, event.ts]),
      teamId: config.teamId,
      userId: event.user,
      channelId: event.channel,
      ts: event.ts,
      threadTs: event.thread_ts ?? event.ts,
      text,
      direct,
      mention,
    },
  };
}
