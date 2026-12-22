import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Store } from '../store.ts';
import type { OperatorSession } from '../runtime-types.ts';
import type { Authorization } from '../../shared/contracts/entities.ts';
import type {
  NotificationInstallation,
  NotificationKind,
  NotificationPayload,
  NotificationRegistration,
} from '../../shared/contracts/notifications.ts';
import { installationID, notificationRegistration } from './registration.ts';
import type { NotificationTransport } from './transport.ts';

type Installation = NotificationRegistration & {
  userId: string;
  workspaceId: string;
  authorizationVersion: number;
};
type InstallationRow = {
  id: string;
  json: Installation;
  session_id: string;
  generation: string;
  expires_at: string;
};
type DeliveryRow = {
  id: string;
  installation_id: string;
  generation: string;
  bot_id: string;
  kind: NotificationKind;
  created_at: string;
};
const bodies: Record<NotificationKind, string> = {
  reply: 'A bot has replied. Open LottaBots to read it.',
  'task-completed': 'A bot finished its task. Open LottaBots for details.',
  'task-failed': 'A bot task needs your attention. Open LottaBots for details.',
  reminder: 'You have a reminder. Open LottaBots to view it.',
};

export class NotificationService {
  #store: Store;
  #transport: NotificationTransport;
  #origin: string;
  #revoked = new Set<string>();
  #busy = false;
  #closed = false;
  constructor(store: Store, transport: NotificationTransport, origin: string) {
    this.#store = store;
    this.#transport = transport;
    this.#origin = new URL(origin).origin;
  }
  configuration() {
    return this.#transport.configuration();
  }
  /** Login sessions are memory-only. A runtime cold start must not revive old push authority. */
  async initialize() {
    await this.#store.transaction(async () => {
      await this.#store.query('DELETE FROM notification_installations');
    });
  }
  close() {
    this.#closed = true;
  }
  #identity(session: OperatorSession): Authorization {
    return {
      userId: session.userId || 'local',
      workspaceId: session.workspaceId || 'local',
      authorizationVersion: session.authorizationVersion || 0,
    };
  }
  async #authorize(session: OperatorSession) {
    if (this.#closed || this.#revoked.has(session.id) || session.expiresAt <= Date.now())
      throw new Error('Notification session expired');
    if (this.#store.tenantScoped) await this.#store.assertMembership(this.#identity(session));
  }
  async register(
    id: string,
    input: unknown,
    session: OperatorSession,
  ): Promise<NotificationInstallation> {
    id = installationID(id);
    const registration = notificationRegistration(input);
    const config = this.configuration();
    if (registration.platform === 'web' ? !config.webPushAvailable : !config.apnsAvailable)
      throw new Error('Push delivery is not configured for this platform');
    return this.#store.transaction(async () => {
      await this.#authorize(session);
      const [previous] = await this.#store.query<InstallationRow>(
        'SELECT * FROM notification_installations WHERE id=$1',
        [id],
      );
      const identity = this.#identity(session);
      if (previous && previous.json.userId !== identity.userId)
        throw new Error('Installation belongs to another account');
      if (!previous) {
        const [count] = await this.#store.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM notification_installations WHERE user_id=$1',
          [identity.userId],
        );
        if (Number(count.count) >= 32)
          throw new Error('Too many notification installations; remove an existing device first');
      }
      const value: Installation = { ...registration, ...identity };
      const generation =
        previous?.session_id === session.id && isDeepStrictEqual(previous.json, value)
          ? previous.generation
          : randomUUID();
      if (previous && previous.generation !== generation)
        await this.#store.query('DELETE FROM notification_presence WHERE installation_id=$1', [id]);
      // One endpoint/token represents one OS subscription. Rotate away stale session ownership.
      const endpoint = registration.subscription?.endpoint || registration.token;
      await this.#store.query(
        "DELETE FROM notification_installations WHERE id<>$1 AND (json->'subscription'->>'endpoint'=$2 OR json->>'token'=$2)",
        [id, endpoint],
      );
      await this.#store.query(
        `INSERT INTO notification_installations(id,user_id,session_id,generation,expires_at,json) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(${this.#store.tenantScoped ? 'workspace_id,' : ''}id) DO UPDATE SET user_id=excluded.user_id,session_id=excluded.session_id,generation=excluded.generation,expires_at=excluded.expires_at,json=excluded.json`,
        [
          id,
          identity.userId,
          session.id,
          generation,
          Math.min(session.expiresAt, Date.now() + 30 * 86400_000),
          value,
        ],
      );
      return {
        id,
        platform: registration.platform,
        preferences: registration.preferences,
        enabled: true,
      };
    });
  }
  async get(id: string, session: OperatorSession): Promise<NotificationInstallation | null> {
    return this.#store.transaction(async () => {
      await this.#authorize(session);
      const [row] = await this.#store.query<InstallationRow>(
        'SELECT * FROM notification_installations WHERE id=$1 AND user_id=$2 AND session_id=$3 AND expires_at>$4',
        [installationID(id), this.#identity(session).userId, session.id, Date.now()],
      );
      return row
        ? {
            id: row.id,
            platform: row.json.platform,
            preferences: row.json.preferences,
            enabled: true,
          }
        : null;
    });
  }
  async remove(id: string, session: OperatorSession) {
    await this.#store.transaction(async () => {
      await this.#authorize(session);
      await this.#store.query(
        'DELETE FROM notification_installations WHERE id=$1 AND user_id=$2 AND session_id=$3',
        [installationID(id), this.#identity(session).userId, session.id],
      );
    });
  }
  async presence(
    id: string,
    session: OperatorSession,
    active: boolean,
    botId: string | null,
    sourceId?: string,
  ) {
    const source = sourceId === undefined ? 'native' : installationID(sourceId);
    id = installationID(id);
    await this.#store.transaction(async () => {
      await this.#authorize(session);
      const [installation] = await this.#store.query<{ id: string }>(
        'SELECT id FROM notification_installations WHERE id=$1 AND user_id=$2 AND session_id=$3 AND expires_at>$4',
        [id, this.#identity(session).userId, session.id, Date.now()],
      );
      if (!installation) return;
      await this.#store.query('DELETE FROM notification_presence WHERE expires_at<=$1', [
        Date.now(),
      ]);
      if (!active || !botId) {
        await this.#store.query(
          'DELETE FROM notification_presence WHERE installation_id=$1 AND source_id=$2',
          [id, source],
        );
        return;
      }
      await this.#store.bot(botId);
      const [count] = await this.#store.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM notification_presence WHERE installation_id=$1 AND source_id<>$2',
        [id, source],
      );
      if (Number(count.count) >= 32) throw new Error('Too many active notification sources');
      await this.#store.query(
        `INSERT INTO notification_presence(installation_id,source_id,bot_id,expires_at) VALUES ($1,$2,$3,$4)
        ON CONFLICT(${this.#store.tenantScoped ? 'workspace_id,' : ''}installation_id,source_id) DO UPDATE SET bot_id=excluded.bot_id,expires_at=excluded.expires_at`,
        [id, source, botId, Date.now() + 70_000],
      );
    });
  }
  endSession(id: string) {
    this.#revoked.add(id);
    // The synchronous tombstone fences sends immediately, even before durable deletion finishes.
    return this.#store.transaction(() =>
      this.#store.query('DELETE FROM notification_installations WHERE session_id=$1', [id]),
    );
  }
  #active(row: InstallationRow) {
    return (
      !this.#closed && !this.#revoked.has(row.session_id) && Number(row.expires_at) > Date.now()
    );
  }
  async #eligible(delivery: DeliveryRow) {
    return this.#store.transaction(async () => {
      const [row] = await this.#store.query<InstallationRow>(
        'SELECT * FROM notification_installations WHERE id=$1 AND generation=$2',
        [delivery.installation_id, delivery.generation],
      );
      if (!row || !this.#active(row)) return null;
      const [viewing] = await this.#store.query<{ installation_id: string }>(
        'SELECT installation_id FROM notification_presence WHERE installation_id=$1 AND bot_id=$2 AND expires_at>$3 LIMIT 1',
        [row.id, delivery.bot_id, Date.now()],
      );
      if (viewing) return null;
      if (this.#store.tenantScoped) {
        try {
          await this.#store.assertMembership(row.json);
        } catch {
          await this.#store.query('DELETE FROM notification_installations WHERE id=$1', [row.id]);
          return null;
        }
      }
      const [bot] = await this.#store.query<{ json: { deletedAt?: number } }>(
        'SELECT json FROM bots WHERE id=$1',
        [delivery.bot_id],
      );
      return bot && !bot.json.deletedAt ? row : null;
    });
  }
  async tick() {
    if (this.#busy || this.#closed) return;
    this.#busy = true;
    try {
      const now = Date.now();
      const rows = await this.#store.transaction(async () => {
        await this.#store.query('DELETE FROM notification_presence WHERE expires_at<=$1', [now]);
        await this.#store.query('DELETE FROM notification_installations WHERE expires_at<=$1', [
          now,
        ]);
        await this.#store.query('DELETE FROM notification_outbox WHERE created_at<$1', [
          now - 7 * 86400_000,
        ]);
        // Never resend a claimed request after a crash or timeout: provider acceptance is uncertain.
        await this.#store.query(
          "UPDATE notification_outbox SET status='unknown',updated_at=$1 WHERE status='sending' AND updated_at<$2",
          [now, now - 60_000],
        );
        await this.#store.query(
          "UPDATE notification_outbox SET status='suppressed',updated_at=$1 WHERE status='pending' AND created_at<$2",
          [now, now - 3600_000],
        );
        const pending = await this.#store.query<DeliveryRow>(
          "SELECT * FROM notification_outbox WHERE status='pending' ORDER BY created_at,id LIMIT 20 FOR UPDATE SKIP LOCKED",
        );
        for (const row of pending)
          await this.#store.query(
            "UPDATE notification_outbox SET status='sending',updated_at=$3 WHERE id=$1 AND installation_id=$2 AND status='pending'",
            [row.id, row.installation_id, now],
          );
        return pending;
      });
      for (const delivery of rows) {
        const registration = await this.#eligible(delivery);
        let status = 'suppressed';
        if (registration && this.#active(registration)) {
          const payload: NotificationPayload = {
            version: 1,
            notificationId: createHash('sha256').update(delivery.id).digest('hex'),
            installationId: registration.id,
            botId: delivery.bot_id,
            userId: registration.json.userId,
            workspaceId: registration.json.workspaceId,
            serverOrigin: this.#origin,
            kind: delivery.kind,
            title: 'LottaBots',
            body: bodies[delivery.kind],
            url: `/?bot=${encodeURIComponent(delivery.bot_id)}`,
          };
          const outcome = await this.#transport
            .send(registration.json, payload, () => this.#active(registration))
            .catch(() => 'unknown' as const);
          status = outcome === 'invalid' ? 'rejected' : outcome;
          if (outcome === 'invalid')
            await this.#store.transaction(() =>
              this.#store.query(
                'DELETE FROM notification_installations WHERE id=$1 AND generation=$2',
                [registration.id, registration.generation],
              ),
            );
        }
        await this.#store.transaction(() =>
          this.#store.query(
            "UPDATE notification_outbox SET status=$3,updated_at=$4 WHERE id=$1 AND installation_id=$2 AND status='sending'",
            [delivery.id, delivery.installation_id, status, Date.now()],
          ),
        );
      }
    } finally {
      this.#busy = false;
    }
  }
}
