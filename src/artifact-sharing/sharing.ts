import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Authorization, ArtifactRecord } from '../../shared/contracts/entities.ts';
import type { ArtifactShareState } from '../../shared/contracts/artifact-share.ts';
import { record } from '../../shared/contracts/validation.ts';
import type { Store } from '../store.ts';
import { tenantContext } from '../tenancy/capability.ts';
import { equal } from '../session.ts';

type Capability = { artifactId: string; sha256: string; scope?: Authorization };
type SavedShare = {
  nonce: string;
  tokenHash: string;
  capability: Capability;
  createdAt: number;
  publishedArtifactId: string;
  publishedSha256: string;
  publishedAt: number;
};
export type SharedArtifact = ArtifactRecord & { content: Buffer; previewText?: string };
const purpose = Buffer.from('render-bots-artifact-share-v1');
const key = (secret: string) => createHash('sha256').update(purpose).update(secret).digest();

const digest = (token: string) => createHash('sha256').update(token).digest('hex');
function encode(secret: string, value: Capability, nonce: string): string {
  const iv = Buffer.from(nonce, 'hex');
  const cipher = createCipheriv('aes-256-gcm', key(secret), iv);
  cipher.setAAD(purpose);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

/** Authenticate opaque routing data before selecting a workspace; no browser identity is used. */
export function decodeArtifactShare(secret: string, token: string): Capability {
  if (!/^[A-Za-z0-9_-]{80,1024}$/.test(token)) throw new Error('Share unavailable');
  const bytes = Buffer.from(token, 'base64url');
  if (bytes.toString('base64url') !== token) throw new Error('Share unavailable');
  const decipher = createDecipheriv('aes-256-gcm', key(secret), bytes.subarray(0, 12));
  decipher.setAAD(purpose);
  decipher.setAuthTag(bytes.subarray(12, 28));
  const value = record(
    JSON.parse(
      Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'),
    ) as unknown,
  );
  if (
    typeof value.artifactId !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(value.artifactId) ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.sha256)
  )
    throw new Error('Share unavailable');
  return {
    artifactId: value.artifactId,
    sha256: value.sha256,
    ...(value.scope === undefined ? {} : { scope: tenantContext(value.scope) }),
  };
}

async function savedShare(store: Store, id: string): Promise<SavedShare | null> {
  const [row] = await store.query<{ share: unknown }>(
    "SELECT json->'publicShare' AS share FROM artifacts WHERE id=$1 FOR UPDATE",
    [id],
  );
  if (!row) throw new Error('Artifact not found');
  if (row.share === null) return null;
  const share = record(row.share);
  if (
    typeof share.nonce !== 'string' ||
    !/^[a-f0-9]{24}$/.test(share.nonce) ||
    typeof share.tokenHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(share.tokenHash) ||
    typeof share.createdAt !== 'number'
  )
    throw new Error('Invalid sharing state');
  const value = record(share.capability);
  if (
    value.artifactId !== id ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.sha256)
  )
    throw new Error('Invalid sharing state');
  const capability: Capability = {
    artifactId: id,
    sha256: value.sha256,
    ...(value.scope === undefined ? {} : { scope: tenantContext(value.scope) }),
  };
  const publishedArtifactId = share.publishedArtifactId ?? id;
  const publishedSha256 = share.publishedSha256 ?? capability.sha256;
  const publishedAt = share.publishedAt ?? share.createdAt;
  if (
    typeof publishedArtifactId !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(publishedArtifactId) ||
    typeof publishedSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(publishedSha256) ||
    typeof publishedAt !== 'number' ||
    !Number.isFinite(publishedAt)
  )
    throw new Error('Invalid publication state');
  return {
    nonce: share.nonce,
    tokenHash: share.tokenHash,
    capability,
    createdAt: share.createdAt,
    publishedArtifactId,
    publishedSha256,
    publishedAt,
  };
}

export async function readSharedArtifact(
  store: Store,
  secret: string,
  token: string,
): Promise<SharedArtifact> {
  const capability = decodeArtifactShare(secret, token);
  if ((capability.scope?.workspaceId ?? undefined) !== store.workspaceId)
    throw new Error('Share unavailable');
  return store.transaction(async () => {
    if (capability.scope) await store.assertMembership(capability.scope);
    const share = await savedShare(store, capability.artifactId);
    if (!share || !equal(share.tokenHash, digest(token))) throw new Error('Share unavailable');
    const root = await store.artifact(capability.artifactId);
    if (root.sha256 !== capability.sha256) throw new Error('Share unavailable');
    const artifact = await store.artifact(share.publishedArtifactId, true);
    if (
      (artifact.seriesId ?? artifact.id) !== root.id ||
      artifact.botId !== root.botId ||
      artifact.sha256 !== share.publishedSha256
    )
      throw new Error('Share unavailable');
    if (artifact.previewArtifactId) {
      const preview = await store.artifact(artifact.previewArtifactId, true);
      if (
        preview.botId === artifact.botId &&
        preview.taskId === artifact.taskId &&
        preview.mime === 'text/markdown'
      )
        return { ...artifact, previewText: preview.content.toString('utf8').slice(0, 60000) };
    }
    return artifact;
  });
}

/** Owner operations run inside the HTTP ownership transaction. Contents stay immutable. */
export class ArtifactSharing {
  #store: Store;
  #secret: string;
  #origin: string;
  #scope: Authorization | undefined;
  constructor(store: Store, secret: string, origin: string, scope?: Authorization) {
    this.#store = store;
    this.#secret = secret;
    this.#origin = new URL(origin).origin;
    this.#scope = scope ? tenantContext(scope) : undefined;
    if (this.#scope?.workspaceId !== store.workspaceId)
      throw new Error('Sharing workspace mismatch');
  }
  async #root(id: string) {
    if (this.#scope) await this.#store.assertMembership(this.#scope);
    const artifact = await this.#store.artifact(id);
    const root = await this.#store.artifact(artifact.seriesId ?? id);
    if (root.botId !== artifact.botId) throw new Error('Invalid artifact series');
    return { root, artifact };
  }
  async state(id: string): Promise<ArtifactShareState> {
    return this.#store.transaction(async () => {
      const { root } = await this.#root(id);
      const share = await savedShare(this.#store, root.id);
      if (!share || JSON.stringify(share.capability.scope) !== JSON.stringify(this.#scope))
        return { share: null };
      const token = encode(this.#secret, share.capability, share.nonce);
      if (!equal(digest(token), share.tokenHash)) return { share: null };
      const published = await this.#store.artifact(share.publishedArtifactId);
      return {
        share: {
          url: `${this.#origin}/share/${token}`,
          createdAt: share.createdAt,
          publishedAt: share.publishedAt,
          publishedArtifactId: published.id,
          publishedVersion: published.version ?? 1,
        },
      };
    });
  }
  async create(id: string): Promise<ArtifactShareState> {
    return this.#store.transaction(async () => {
      const { root, artifact } = await this.#root(id);
      const current = await this.state(id);
      if (current.share) return current;
      const capability: Capability = {
        artifactId: root.id,
        sha256: root.sha256,
        ...(this.#scope ? { scope: this.#scope } : {}),
      };
      const nonce = randomBytes(12).toString('hex');
      const now = Date.now();
      const share: SavedShare = {
        nonce,
        capability,
        tokenHash: digest(encode(this.#secret, capability, nonce)),
        createdAt: now,
        publishedAt: now,
        publishedArtifactId: artifact.id,
        publishedSha256: artifact.sha256,
      };
      await this.#store.query(
        "UPDATE artifacts SET json=jsonb_set(json,'{publicShare}',$2::jsonb) WHERE id=$1",
        [root.id, share],
      );
      return this.state(id);
    });
  }
  async publish(id: string, expectedPublishedArtifactId: string): Promise<ArtifactShareState> {
    return this.#store.transaction(async () => {
      const { root, artifact } = await this.#root(id);
      const current = await this.state(id);
      if (!current.share) throw new Error('Create a share link before publishing an update');
      const share = await savedShare(this.#store, root.id);
      if (!share) throw new Error('Share unavailable');
      if (share.publishedArtifactId === artifact.id) return current;
      if (share.publishedArtifactId !== expectedPublishedArtifactId)
        throw new Error('Published version changed. Review it before publishing.');
      if ((artifact.version ?? 1) <= current.share.publishedVersion)
        throw new Error('Only a newer draft can be published');
      await this.#store.query(
        "UPDATE artifacts SET json=jsonb_set(json,'{publicShare}',$2::jsonb) WHERE id=$1",
        [
          root.id,
          {
            ...share,
            publishedArtifactId: artifact.id,
            publishedSha256: artifact.sha256,
            publishedAt: Date.now(),
          },
        ],
      );
      return this.state(id);
    });
  }
  async revoke(id: string): Promise<ArtifactShareState> {
    return this.#store.transaction(async () => {
      const { root } = await this.#root(id);
      await this.#store.query("UPDATE artifacts SET json=json-'publicShare' WHERE id=$1", [
        root.id,
      ]);
      return { share: null };
    });
  }
}
