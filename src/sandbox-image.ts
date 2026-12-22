import type { SandboxesClient } from '@renderinc/sdk';
export type SandboxImageConfig = Readonly<{
  imageId: string;
  sandboxGroupId: string;
  sourceDigest: string;
  ownerId: string;
}>;
/** Immutable image selection. A configured but invalid image never falls back. */
const imageIdPattern = /^sbb-[a-z0-9]{20}$/;
const groupIdPattern = /^sbg-[a-z0-9]{20}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
export function sandboxImageConfig(env = process.env): SandboxImageConfig | null {
  const imageId = env.SANDBOX_IMAGE_ID?.trim(),
    sandboxGroupId = env.SANDBOX_GROUP_ID?.trim(),
    sourceDigest = env.SANDBOX_IMAGE_DIGEST?.trim();
  if (!imageId && !sandboxGroupId && !sourceDigest) return null;
  if (!imageId || !imageIdPattern.test(imageId))
    throw new Error('SANDBOX_IMAGE_ID must be an immutable sbb image ID');
  if (!sandboxGroupId || !groupIdPattern.test(sandboxGroupId))
    throw new Error('SANDBOX_GROUP_ID is required with a prebuilt image');
  if (!sourceDigest || !digestPattern.test(sourceDigest))
    throw new Error('SANDBOX_IMAGE_DIGEST must pin the imported OCI digest');
  if (!env.RENDER_WORKSPACE_ID || !/^tea-[a-z0-9]{20}$/.test(env.RENDER_WORKSPACE_ID))
    throw new Error('RENDER_WORKSPACE_ID is required with a prebuilt image');
  return Object.freeze({ imageId, sandboxGroupId, sourceDigest, ownerId: env.RENDER_WORKSPACE_ID });
}
export async function resolveSandboxImage(
  sandboxes: SandboxesClient,
  config: SandboxImageConfig | null,
) {
  if (!config) return { create: {}, receipt: { mode: 'base' } };
  // Check workspace ownership before either image lookup or resource creation.
  const group = await sandboxes.getGroup(config.sandboxGroupId);
  if (group.id !== config.sandboxGroupId || group.ownerId !== config.ownerId)
    throw new Error('Sandbox image group does not belong to the configured workspace');
  const image = await sandboxes.images.get(
    { sandboxGroupId: config.sandboxGroupId, imageId: config.imageId },
    AbortSignal.timeout(15_000),
  );
  if (
    image.id !== config.imageId ||
    image.sandboxGroupId !== config.sandboxGroupId ||
    image.status !== 'succeeded' ||
    image.sourceDigest !== config.sourceDigest
  )
    throw new Error('Configured sandbox image is unavailable or its digest does not match');
  return {
    create: { sandboxGroupId: config.sandboxGroupId, image: config.imageId },
    receipt: {
      mode: 'prebuilt',
      imageId: config.imageId,
      sandboxGroupId: config.sandboxGroupId,
      sourceDigest: config.sourceDigest,
      contractVersion: 1,
    },
  };
}
