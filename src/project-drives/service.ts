import { randomUUID } from 'node:crypto';
import type { ProjectDrive } from '../../shared/contracts/project-drive.ts';
import { fields, names, revision } from '../catalog/validation.ts';
import { workspaceOperation } from '../catalog/repository.ts';
import { text, type Store } from '../store.ts';

export async function projectDrives(store: Store): Promise<ProjectDrive[]> {
  return store.query<ProjectDrive>(`SELECT d.id,d.label,d.revision,
    ARRAY(SELECT bot_id FROM project_drive_bots WHERE drive_id=d.id ORDER BY bot_id) AS "botIds"
    FROM project_drives d ORDER BY d.label`);
}

export async function assignedDrive(store: Store, botId: string) {
  const [row] = await store.query<{ drive_id: string }>(
    'SELECT drive_id FROM project_drive_bots WHERE bot_id=$1',
    [botId],
  );
  return row?.drive_id;
}

export async function saveProjectDrive(store: Store, value: unknown, requestId: string) {
  const input = fields(value, ['id', 'label', 'botIds', 'expectedRevision']);
  const label = text(input.label, 'Drive name', 80);
  const botIds = names(input.botIds).sort();
  const expected = revision(input.expectedRevision);
  return workspaceOperation(store, `project-drive:${requestId}`, input, null, async () => {
    const drives = await projectDrives(store);
    const current = drives.find((drive) => drive.id === input.id);
    if ((input.id !== undefined && !current) || expected !== (current?.revision ?? 0))
      throw new Error('Project drive changed. Reload its settings.');
    if (drives.some((drive) => drive.id !== current?.id && drive.label === label))
      throw new Error('Choose a different drive name.');
    if (
      drives.some(
        (drive) => drive.id !== current?.id && drive.botIds.some((id) => botIds.includes(id)),
      )
    )
      throw new Error('A selected bot already has a project drive.');
    for (const id of botIds) {
      if ((await store.bot(id)).multiplayerExecution)
        throw new Error('Shared conversations cannot mount project drives.');
    }
    const previous = current?.botIds ?? [];
    const changed = [...new Set([...previous, ...botIds])].filter(
      (id) => previous.includes(id) !== botIds.includes(id),
    );
    if (changed.length) {
      const active = await store.query(
        `SELECT bot_id FROM desktops WHERE bot_id=ANY($1::text[]) AND
        (json->>'stopped' IS DISTINCT FROM 'true' OR (json->>'projectDriveId' IS NOT NULL AND json->>'cleanupConfirmed' IS DISTINCT FROM 'true')) LIMIT 1`,
        [changed],
      );
      if (active.length)
        throw new Error(
          'Stop the affected bots’ sandboxes and confirm cleanup before changing drive access.',
        );
    }
    const id = current?.id ?? randomUUID();
    if (current) {
      await store.query('UPDATE project_drives SET label=$2,revision=revision+1 WHERE id=$1', [
        id,
        label,
      ]);
      await store.query('DELETE FROM project_drive_bots WHERE drive_id=$1', [id]);
    } else
      await store.query('INSERT INTO project_drives(id,label,revision) VALUES($1,$2,1)', [
        id,
        label,
      ]);
    await store.query(
      'INSERT INTO project_drive_bots(drive_id,bot_id) SELECT $1,id FROM unnest($2::text[]) AS id',
      [id, botIds],
    );
    return { id, label, revision: expected + 1, botIds };
  });
}
