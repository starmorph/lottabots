import { readResponseJson } from '../http/response-body.ts';
import { isRecord } from '../../shared/contracts/validation.ts';

// Mount outside /home so a base-image sandbox can still create the bot user and its home.
export const PROJECT_DRIVE_MOUNT = '/mnt/render-bots-project';

export function projectDriveMount(id: unknown) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
    throw new Error('Invalid project drive assignment');
  return { name: `render-bots-${id}`, mountPath: PROJECT_DRIVE_MOUNT };
}

export function confirmProjectDrive(sandbox: unknown, id?: string) {
  const mounts = isRecord(sandbox) ? sandbox.sharedFilesystems : undefined;
  if (id === undefined) {
    if (mounts === undefined || (Array.isArray(mounts) && !mounts.length)) return;
    throw new Error('Render reported an unassigned project drive');
  }
  const expected = projectDriveMount(id);
  if (
    !Array.isArray(mounts) ||
    mounts.length !== 1 ||
    !isRecord(mounts[0]) ||
    mounts[0].name !== expected.name ||
    mounts[0].mountPath !== expected.mountPath
  )
    throw new Error('Render did not confirm the assigned project drive');
}

// The pinned SDK drops sharedFilesystems when constructing its create body. Use the same
// single POST as the Render CLI for drive-backed sandboxes. Leave normal creates on the SDK.
export async function createProjectSandbox(
  id: string,
  source: { sandboxGroupId?: string; image?: string; snapshotId?: string },
  options: { plan: string; timeoutSeconds: number; networkPolicy: { type: 'allow-all' } },
  { env = process.env, request = fetch } = {},
) {
  const mount = projectDriveMount(id);
  const ownerId = env.RENDER_WORKSPACE_ID;
  if (!env.RENDER_API_KEY || !ownerId || !/^tea-[a-z0-9]+$/.test(ownerId) || !source.sandboxGroupId)
    throw new Error(
      'Project drives require a configured Render workspace and verified sandbox group',
    );
  const response = await request('https://api.render.com/v1/sandboxes', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${env.RENDER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...options,
      ownerId,
      sandboxGroupId: source.sandboxGroupId,
      buildId: source.image,
      snapshotId: source.snapshotId,
      sharedFilesystems: [mount],
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Render project sandbox creation returned HTTP ${response.status}`);
  }
  const result: unknown = await readResponseJson(response, 1_000_000);
  if (!isRecord(result) || typeof result.id !== 'string' || !/^sbx-[a-z0-9]+$/.test(result.id))
    throw new Error('Render did not confirm a sandbox ID');
  return { id: result.id };
}
