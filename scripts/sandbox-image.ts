import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { record } from '../shared/contracts/validation.ts';
import { sandboxClient } from '../src/render.ts';
import { sandboxImageConfig, resolveSandboxImage } from '../src/sandbox-image.ts';

// Operator-only tool. Never import a mutable registry tag or echo credentials.
// Import dispatch is sent once; a transport failure requires reconciliation.
const [command, sourceOrReceipt] = process.argv.slice(2);
const root = new URL('../.state/sandbox-images/', import.meta.url);
try {
  const client = sandboxClient();
  if (command === 'import') {
    if (!/^[a-z0-9][a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(sourceOrReceipt || ''))
      throw new Error('Use an OCI repository@sha256 digest');
    const sourceDigest = sourceOrReceipt.split('@')[1];
    // Validate the selected scope before dispatching a resource mutation.
    const config = sandboxImageConfig({
      ...process.env,
      SANDBOX_IMAGE_ID: 'sbb-' + '0'.repeat(20),
      SANDBOX_IMAGE_DIGEST: sourceDigest,
    });
    if (!config) throw new Error('Missing image configuration');
    const group = await client.getGroup(config.sandboxGroupId);
    if (group.id !== config.sandboxGroupId || group.ownerId !== config.ownerId)
      throw new Error('Wrong workspace');
    const username = process.env.IMAGE_REGISTRY_USERNAME,
      password = process.env.IMAGE_REGISTRY_PASSWORD;
    if (!!username !== !!password) throw new Error('Both registry credentials are required');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const receiptUrl = new URL(`${Date.now()}-import.json`, root);
    const receipt: {
      status: string;
      source: string;
      sandboxGroupId: string;
      ownerId: string;
      sourceDigest: string;
      imageId?: string;
    } = {
      status: 'dispatching',
      source: sourceOrReceipt,
      sandboxGroupId: config.sandboxGroupId,
      ownerId: config.ownerId,
      sourceDigest,
    };
    await writeFile(receiptUrl, JSON.stringify(receipt, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    console.log(`Import receipt: ${receiptUrl.pathname}`);
    const image = await client.images.import({
      sandboxGroupId: config.sandboxGroupId,
      name: 'render-bots-v1',
      source: sourceOrReceipt,
      ...(username && password ? { registryCredentials: { username, password } } : {}),
    });
    receipt.imageId = image.id;
    receipt.status = 'submitted';
    await writeFile(receiptUrl, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    console.log(
      `Import submitted: ${image.id}. Inspect this receipt; do not re-dispatch on an uncertain result.`,
    );
  } else if (command === 'verify') {
    const receipt = record(JSON.parse(await readFile(resolve(sourceOrReceipt), 'utf8')) as unknown);
    if (
      typeof receipt.ownerId !== 'string' ||
      typeof receipt.imageId !== 'string' ||
      typeof receipt.sandboxGroupId !== 'string' ||
      typeof receipt.sourceDigest !== 'string'
    )
      throw new Error('Invalid image import receipt');
    if (receipt.ownerId !== process.env.RENDER_WORKSPACE_ID)
      throw new Error('Receipt belongs to a different workspace');
    const config = sandboxImageConfig({
      ...process.env,
      SANDBOX_IMAGE_ID: receipt.imageId,
      SANDBOX_GROUP_ID: receipt.sandboxGroupId,
      SANDBOX_IMAGE_DIGEST: receipt.sourceDigest,
    });
    const selected = await resolveSandboxImage(client, config);
    console.log(JSON.stringify(selected.receipt, null, 2));
    console.log(
      'Image import verified. Run a sandbox smoke check before setting the three SANDBOX_IMAGE_* / SANDBOX_GROUP_ID environment values.',
    );
  } else
    throw new Error(
      'Usage: node --env-file=.env scripts/sandbox-image.ts import repository@sha256:digest | verify receipt.json',
    );
} catch {
  console.error(
    'Image operation could not be confirmed. No mutation was retried. Check the local receipt and selected workspace; SDK errors and credentials are intentionally omitted.',
  );
  process.exitCode = 1;
}
