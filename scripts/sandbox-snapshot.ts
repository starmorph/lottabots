import { record } from '../shared/contracts/validation.ts';
// Build a reusable, credential-free dependency snapshot from the reviewed recipe.
// Never capture an existing bot: its files, browser and relay contain private state.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { sandboxClient } from '../src/render.ts';

const client = sandboxClient(),
  groupId = process.env.SANDBOX_GROUP_ID;
const receiptPath = process.argv[2];
if (
  !receiptPath ||
  !groupId ||
  !/^sbg-[a-z0-9]{20}$/.test(groupId || '') ||
  !/^tea-[a-z0-9]{20}$/.test(process.env.RENDER_WORKSPACE_ID || '')
)
  throw new Error('Provide a new receipt path, SANDBOX_GROUP_ID and RENDER_WORKSPACE_ID');
const recipe = await readFile(new URL('../desktop/image/install.sh', import.meta.url));
const group = await client.getGroup(groupId);
if (group.ownerId !== process.env.RENDER_WORKSPACE_ID)
  throw new Error('Snapshot group belongs to another workspace');
const receipt: {
  ownerId: string;
  sandboxGroupId: string;
  plan: string;
  recipeSha256: string;
  status: string;
  createdAt: string;
  sourceSandboxId?: string;
  snapshotId?: string;
  sourceTerminated?: boolean;
} = {
  ownerId: group.ownerId,
  sandboxGroupId: groupId,
  plan: process.env.SANDBOX_PLAN || '2c-4g',
  recipeSha256: createHash('sha256').update(recipe).digest('hex'),
  status: 'creating-source',
  createdAt: new Date().toISOString(),
};
await mkdir(new URL('../.state/sandbox-images/', import.meta.url), {
  recursive: true,
  mode: 0o700,
});
await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const save = () => writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
let source;
try {
  // Deliberately no environment variables or per-bot files in the guest.
  source = await client.create({
    sandboxGroupId: groupId,
    plan: receipt.plan,
    timeoutSeconds: 900,
    networkPolicy: { type: 'allow-all' },
  });
  receipt.sourceSandboxId = source.id;
  await save();
  console.log(JSON.stringify({ stage: 'source-created', sandboxId: source.id }));
  await client.waitUntilRunning(source.id, { timeoutMs: 120_000 });
  await client.upload(
    source.id,
    '/opt/render-cli.ts',
    await readFile(new URL('../desktop/image/render-cli.ts', import.meta.url)),
  );
  await client.upload(source.id, '/tmp/render-bots-install.sh', recipe);
  const stream = await client.exec(
    source.id,
    'timeout -k 10 600 bash /tmp/render-bots-install.sh && rm /tmp/render-bots-install.sh',
  );
  let exit,
    tail = '';
  for await (const event of stream) {
    if (event.type === 'exit') exit = event.exit_code;
    else tail = (tail + event.data).slice(-2000);
  }
  if (exit !== 0) {
    console.error(tail);
    throw new Error('Dependency installation did not confirm success');
  }
  receipt.status = 'capturing';
  await save();
  console.log(JSON.stringify({ stage: 'dependencies-installed' }));
  const snapshot = await client.snapshots.create({
    sandboxId: source.id,
    kind: 'runtime',
    name: `render-bots-${receipt.recipeSha256.slice(0, 12)}`,
  });
  receipt.snapshotId = snapshot.id;
  await save();
  console.log(JSON.stringify({ stage: 'snapshot-requested', snapshotId: snapshot.id }));
  const available = await client.snapshots.waitUntilAvailable(
    { sandboxGroupId: groupId, snapshotId: snapshot.id },
    { timeoutMs: 300_000 },
  );
  Object.assign(receipt, {
    status: 'available',
    kind: available.kind,
    expiresAt: available.expiresAt,
  });
  await save();
  console.log(
    JSON.stringify({
      stage: 'snapshot-available',
      snapshotId: available.id,
      expiresAt: available.expiresAt,
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      stage: receipt.status,
      error: record(error).name,
      httpStatus: record(error).statusCode ?? null,
      receipt: receiptPath,
    }),
  );
  process.exitCode = 1;
} finally {
  if (source) {
    await client.terminate(source.id);
    const stopped = await client.get(source.id);
    receipt.sourceTerminated = stopped.status === 'terminated';
    await save();
    console.log(
      JSON.stringify({ stage: 'source-cleanup', sandboxId: source.id, status: stopped.status }),
    );
    if (!receipt.sourceTerminated) process.exitCode = 1;
  }
}
