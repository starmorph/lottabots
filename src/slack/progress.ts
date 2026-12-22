import type { SlackConfig } from './config.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import { readJson } from '../connections/http.ts';

export type SlackProgressStatus =
  | ''
  | 'is waiting to start…'
  | 'is getting ready…'
  | 'is working…'
  | 'is writing…';
export type SlackProgressTarget = { channelId: string; threadTs: string };
export type SlackProgressTransport = (
  target: SlackProgressTarget,
  status: SlackProgressStatus,
) => Promise<void>;

export function slackProgressTransport(
  config: SlackConfig,
  fetchImpl = fetch,
): SlackProgressTransport {
  return async (target, status) => {
    const response = await fetchImpl('https://slack.com/api/assistant.threads.setStatus', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
      headers: {
        Authorization: `Bearer ${config.botToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ channel_id: target.channelId, thread_ts: target.threadTs, status }),
    });
    if (!response.ok) {
      console.warn(`Slack progress rejected: HTTP ${response.status}`);
      throw new Error('Slack progress unavailable');
    }
    const result: unknown = await readJson(response, { maxBytes: 16000 });
    if (!isRecord(result) || result.ok !== true) {
      // Log only Slack's documented error-code shape; anything else in the body stays private.
      const code =
        isRecord(result) && typeof result.error === 'string' && /^[a-z_]{1,64}$/.test(result.error)
          ? result.error
          : 'unknown';
      console.warn(`Slack progress rejected: ${code}`);
      throw new Error('Slack progress unavailable');
    }
  };
}

export function slackTaskProgress(
  task: { status: string; replyState: string | null; replyUpdatedAt: string | null } | undefined,
  now = Date.now(),
): SlackProgressStatus {
  if (!task) return '';
  if (task.status === 'queued') return 'is waiting to start…';
  if (task.status === 'dispatching') return 'is getting ready…';
  if (task.status !== 'running') return '';
  const updated = Number(task.replyUpdatedAt);
  return task.replyState === 'streaming' && updated > 0 && updated <= now && now - updated < 30000
    ? 'is writing…'
    : 'is working…';
}

/** Presentation only: no content, task execution, durable effects, or delivery retries.
 * Slack expires status after two minutes. Refreshes always read current authorization/state. */
export class SlackProgress {
  private readonly entries = new Map<
    string,
    { status: SlackProgressStatus; at: number; failed: boolean }
  >();
  private budget = 0;
  private readonly send: SlackProgressTransport | undefined;
  private readonly verify: () => Promise<void>;
  private readonly accepting: () => boolean;
  private readonly now: () => number;
  constructor(
    send: SlackProgressTransport | undefined,
    verify: () => Promise<void>,
    accepting: () => boolean,
    now: () => number = Date.now,
  ) {
    this.send = send;
    this.verify = verify;
    this.accepting = accepting;
    this.now = now;
  }
  private remember(
    key: string,
    entry: { status: SlackProgressStatus; at: number; failed: boolean },
  ) {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > 1000) this.entries.delete(this.entries.keys().next().value!);
  }
  beginTick() {
    this.budget = 4;
  }
  async update(key: string, target: SlackProgressTarget, read: () => Promise<SlackProgressStatus>) {
    if (!this.send || !this.accepting()) return;
    let status: SlackProgressStatus = '';
    try {
      status = await read();
    } catch {
      /* Revocation clears our previous indicator without exposing activity. */
    }
    const previous = this.entries.get(key),
      now = this.now();
    if (!previous && !status) return;
    if (
      previous &&
      ((previous.status === status && (!status || now - previous.at < 45000)) ||
        (previous.failed && now - previous.at < 60000 && !!status))
    )
      return;
    if (this.budget <= 0) return;
    this.budget--;
    try {
      await this.verify();
      // Identity verification can yield: recheck access and task state before publishing progress.
      if (status) {
        try {
          status = await read();
        } catch {
          status = '';
        }
      }
      if (!this.accepting()) return;
      if (!previous && !status) return;
      this.remember(key, { status, at: now, failed: false });
      await this.send(target, status);
    } catch {
      // Record an uncertain presentation update; never replay it immediately or block replies.
      this.remember(key, { status, at: now, failed: true });
    }
  }
}
