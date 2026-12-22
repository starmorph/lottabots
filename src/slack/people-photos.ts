import { createHash } from 'node:crypto';
import type { Authorization } from '../../shared/contracts/entities.ts';
import type { MultiplayerPerson } from '../../shared/contracts/multiplayer.ts';
import { personPhotoPath } from '../../shared/contracts/person-photo.ts';
import type { TenancyStore } from '../tenancy/store.ts';
import { SlackRepository, type SlackAccount } from './repository.ts';
import type { SlackConfig } from './config.ts';
import { slackFailureReason, slackTransport } from './transport.ts';

const refreshMs = 5 * 60_000;
const version = (account: SlackAccount) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        account.link_id,
        account.team_id,
        account.slack_user_id,
        account.authorization_version,
      ]),
    )
    .digest('hex');

/** Company directory photos have their own read-only boundary; bot execution grants are unrelated. */
export class SlackPeoplePhotos {
  private readonly repository: SlackRepository;
  private readonly fetchPhoto: ((userId: string) => Promise<Buffer | null>) | undefined;
  private readonly cache = new Map<string, { expiresAt: number; bytes: Buffer | null }>();
  private readonly pending = new Map<string, Promise<Buffer | null>>();
  private pausedUntil = 0;
  private readonly tenancy: TenancyStore;
  private readonly config: SlackConfig | undefined;
  private readonly now: () => number;
  constructor(
    tenancy: TenancyStore,
    config: SlackConfig | undefined,
    fetchPhoto?: (userId: string) => Promise<Buffer | null>,
    now: () => number = Date.now,
  ) {
    this.tenancy = tenancy;
    this.config = config;
    this.now = now;
    this.repository = new SlackRepository(tenancy);
    const transport = config ? slackTransport(config) : undefined;
    this.fetchPhoto = fetchPhoto ?? (transport ? (userId) => transport.photo(userId) : undefined);
  }

  async people(viewer: Authorization, query = ''): Promise<MultiplayerPerson[]> {
    const members = await this.tenancy.companyPeople(viewer, query);
    if (!this.config) return members.map((member) => member.user);
    const urls = new Map<string, string>();
    // Bounded database concurrency. No provider requests on directory reads.
    for (let start = 0; start < members.length; start += 8) {
      await Promise.all(
        members.slice(start, start + 8).map(async (member) => {
          const account = await this.repository.account(member.scope);
          if (account && account.team_id === this.config?.teamId) {
            urls.set(member.user.id, this.url(member.user.id, account));
          }
        }),
      );
    }
    // Re-read company membership after the asynchronous account lookups.
    const current = await this.tenancy.companyPeople(viewer, query);
    return current.map(({ user }) => ({
      ...user,
      ...(urls.has(user.id) ? { photoUrl: urls.get(user.id) } : {}),
    }));
  }

  /** Photo URLs for specific company members; no directory scan, no provider requests. */
  async photoUrls(viewer: Authorization, userIds: readonly string[]): Promise<Map<string, string>> {
    const urls = new Map<string, string>();
    if (!this.config) return urls;
    const ids = [...new Set(userIds)].slice(0, 100);
    for (let start = 0; start < ids.length; start += 8) {
      await Promise.all(
        ids.slice(start, start + 8).map(async (userId) => {
          const account = await this.account(viewer, userId);
          if (account) urls.set(userId, this.url(userId, account));
        }),
      );
    }
    return urls;
  }

  private url(userId: string, account: SlackAccount): string {
    return `${personPhotoPath(userId, version(account))}?refresh=${Math.floor(this.now() / refreshMs)}`;
  }

  async selfUrl(viewer: Authorization): Promise<string | null> {
    const account = await this.account(viewer, viewer.userId);
    return account ? this.url(viewer.userId, account) : null;
  }

  private async account(viewer: Authorization, userId: string): Promise<SlackAccount | null> {
    if (!this.config) return null;
    const scope =
      userId === viewer.userId ? viewer : (await this.tenancy.companyMember(viewer, userId))?.scope;
    if (!scope) return null;
    const account = await this.repository.account(scope);
    return account?.team_id === this.config.teamId ? account : null;
  }

  private async load(account: SlackAccount, key: string): Promise<Buffer | null> {
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.bytes;
    const existing = this.pending.get(key);
    if (existing) return existing;
    if (!this.fetchPhoto || this.pausedUntil > this.now() || this.pending.size >= 32) return null;
    const fetchPhoto = this.fetchPhoto;
    const pending = (async () => {
      let bytes: Buffer | null = null;
      try {
        bytes = await fetchPhoto(account.slack_user_id);
      } catch (error) {
        // Without this, a missing scope or rejected token shows only as initials.
        console.warn(`Slack photo lookup failed: ${slackFailureReason(error)}`);
        this.pausedUntil = this.now() + refreshMs;
      }
      if (this.cache.size >= 256) {
        const first = this.cache.keys().next().value;
        if (first !== undefined) this.cache.delete(first);
      }
      this.cache.set(key, { bytes, expiresAt: this.now() + refreshMs });
      return bytes;
    })();
    this.pending.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.pending.get(key) === pending) this.pending.delete(key);
    }
  }

  async photo(
    viewer: Authorization,
    userId: string,
    expectedVersion: string,
  ): Promise<Buffer | null> {
    const account = await this.account(viewer, userId);
    if (!account || version(account) !== expectedVersion) return null;
    const bytes = await this.load(account, expectedVersion);
    // Unlinking, relinking or losing company access during a download invalidates it.
    const current = await this.account(viewer, userId);
    if (!current || version(current) !== expectedVersion) return null;
    return bytes;
  }
}
