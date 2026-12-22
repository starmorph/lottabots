import type { InspectorDrive } from '../../shared/contracts/project-drive';
import type { SessionScope } from './session-scope';

export async function openDrive(
  scope: SessionScope,
  url: string,
  drive: NonNullable<InspectorDrive>,
) {
  if (drive.ready) return;
  const result = await scope.json<{ status: string }>(url, { driveId: drive.id, mode: 'open' });
  if (!['starting', 'ready'].includes(result.status))
    throw new Error('The sandbox is unavailable. Check its status in Overview.');
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const current = await scope.json<InspectorDrive>(url);
    if (current?.id !== drive.id) throw new Error('Drive assignment changed. Open Files again.');
    if (current.ready) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    scope.assertActive();
  }
  throw new Error('The sandbox is still starting. Check Files for its status.');
}
