import type { SandboxesClient } from '@renderinc/sdk';
import type { SandboxImageConfig } from './sandbox-image.ts';
export type SnapshotConfig = Readonly<{
  snapshotId: string;
  sandboxGroupId: string;
  ownerId: string;
  plan: string;
}>;
import { sandboxImageConfig, resolveSandboxImage } from './sandbox-image.ts';

// Pin reusable sources by ID. A bad configured source must never silently
// fall back to a slow install or a different workspace's prepared state.
export function sandboxSourceConfig(env = process.env): SandboxImageConfig | SnapshotConfig | null {
  const snapshotId = env.SANDBOX_SNAPSHOT_ID?.trim();
  if (!snapshotId) return sandboxImageConfig(env);
  if (env.SANDBOX_IMAGE_ID?.trim() || env.SANDBOX_IMAGE_DIGEST?.trim())
    throw new Error('Choose a snapshot or an image, not both');
  if (!/^snp-[a-z0-9]{20,40}$/.test(snapshotId))
    throw new Error('SANDBOX_SNAPSHOT_ID must pin a snapshot ID');
  const sandboxGroupId = env.SANDBOX_GROUP_ID?.trim(),
    ownerId = env.RENDER_WORKSPACE_ID;
  if (
    !sandboxGroupId ||
    !ownerId ||
    !/^sbg-[a-z0-9]{20}$/.test(sandboxGroupId) ||
    !/^tea-[a-z0-9]{20}$/.test(ownerId)
  )
    throw new Error('Snapshot requires its sandbox group and workspace');
  return Object.freeze({ snapshotId, sandboxGroupId, ownerId, plan: env.SANDBOX_PLAN || '2c-4g' });
}

export async function resolveSandboxSource(
  sandboxes: SandboxesClient,
  config: SandboxImageConfig | SnapshotConfig | null,
  { now = Date.now(), projectDrive = false } = {},
) {
  // A restored runtime can report the drive attached while the guest has no mount.
  // Start drive bots from base in the same group, which the caller verifies before creation.
  if (projectDrive)
    return {
      create: config ? { sandboxGroupId: config.sandboxGroupId } : {},
      receipt: { mode: 'base' },
    };
  if (!config || !('snapshotId' in config)) return resolveSandboxImage(sandboxes, config);
  const group = await sandboxes.getGroup(config.sandboxGroupId);
  if (group.id !== config.sandboxGroupId || group.ownerId !== config.ownerId)
    throw new Error('Snapshot group does not belong to the configured workspace');
  const snapshot = await sandboxes.snapshots.get(
    { sandboxGroupId: config.sandboxGroupId, snapshotId: config.snapshotId },
    AbortSignal.timeout(15_000),
  );
  if (
    snapshot.id !== config.snapshotId ||
    snapshot.sandboxGroupId !== config.sandboxGroupId ||
    snapshot.status !== 'available'
  )
    throw new Error('Configured snapshot is unavailable');
  if (
    !Number.isFinite(Date.parse(snapshot.expiresAt)) ||
    Date.parse(snapshot.expiresAt) <= now + 60_000
  )
    throw new Error('Configured snapshot has expired or is about to expire; prepare a replacement');
  if (!['runtime', 'filesystem'].includes(snapshot.kind))
    throw new Error('Unsupported snapshot kind');
  if (snapshot.kind === 'runtime' && snapshot.plan !== config.plan)
    throw new Error('Runtime snapshot requires the same sandbox compute plan');
  return {
    create: { sandboxGroupId: config.sandboxGroupId, snapshotId: config.snapshotId },
    receipt: {
      mode: 'snapshot',
      snapshotId: snapshot.id,
      sandboxGroupId: snapshot.sandboxGroupId,
      kind: snapshot.kind,
      plan: snapshot.plan,
      expiresAt: snapshot.expiresAt,
      contractVersion: 1,
    },
  };
}
