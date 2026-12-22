import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ProjectDrive } from '../../shared/contracts/project-drive';
import type { Bot } from '../../shared/contracts/workspace';
import { usePrivateSession } from './private-session';
import { FolderOpen, Plus } from 'lucide-react';
import { Modal } from './ui';
import { ListGroup, ListRow } from './settings-list';
import { useWorkspaceMutation } from './workspace-tools-api';

type DriveBot = Pick<Bot, 'id' | 'name' | 'workspace'>;

function needsStop(bot: DriveBot) {
  return bot.workspace && (!bot.workspace.stopped || bot.workspace.status === 'cleanup-needed');
}

export function ProjectDrives({ bots }: { bots: DriveBot[] }) {
  const { scope } = usePrivateSession();
  const drives = useQuery({
    queryKey: ['project-drives'],
    queryFn: () => scope.json<ProjectDrive[]>('/api/project-drives'),
  });
  const [editing, setEditing] = useState<{ id?: string } | null>(null);
  if (drives.error) return <p role="alert" className="error">{drives.error.message}</p>;
  if (!drives.data) return <p role="status">Loading project drives…</p>;
  const drive = drives.data.find((item) => item.id === editing?.id);
  const names = (ids: string[]) =>
    ids.map((id) => bots.find((bot) => bot.id === id)?.name).filter((name) => name !== undefined);
  return (
    <div className="workspace-tools">
      <p className="settings-intro">
        Folders several bots read and write. Each bot drafts in <code>my-work/</code>, works together
        in <code>shared/projects/</code> and reads team references in <code>shared/knowledge/</code>.
      </p>
      <ListGroup
        title={`${drives.data.length} ${drives.data.length === 1 ? 'drive' : 'drives'}`}
        action={
          <button type="button" className="button small" onClick={() => setEditing({})}>
            <Plus size={14} aria-hidden="true" />
            New drive
          </button>
        }
      >
        {drives.data.map((item) => {
          const members = names(item.botIds);
          return (
            <ListRow
              key={item.id}
              icon={FolderOpen}
              title={item.label}
              meta={members.length ? `${members.join(', ')} · read and write` : 'No bots yet'}
            >
              <button type="button" className="button small" onClick={() => setEditing({ id: item.id })}>
                Edit access
              </button>
            </ListRow>
          );
        })}
        {!drives.data.length && <p className="list-empty">No project drives yet.</p>}
      </ListGroup>
      {editing && (
        <Modal title={drive ? drive.label : 'New project drive'} onClose={() => setEditing(null)}>
          <DriveForm
            key={`${drive?.id ?? 'new'}:${drive?.revision ?? 0}`}
            drive={drive}
            bots={bots}
            drives={drives.data}
            onSave={() => setEditing(null)}
          />
        </Modal>
      )}
    </div>
  );
}

function DriveForm({
  drive,
  bots,
  drives,
  onSave,
}: {
  drive?: ProjectDrive;
  bots: DriveBot[];
  drives: ProjectDrive[];
  onSave: (id: string) => void;
}) {
  const [label, setLabel] = useState(drive?.label ?? '');
  const [selected, setSelected] = useState(drive?.botIds ?? []);
  const action = useWorkspaceMutation<ProjectDrive>();
  const stop = useWorkspaceMutation();
  const changed = (id: string) => selected.includes(id) !== (drive?.botIds.includes(id) ?? false);
  const blocked = bots.filter((bot) => changed(bot.id) && needsStop(bot));
  return (
    <form
      className="workspace-tools"
      onSubmit={(event) => {
        event.preventDefault();
        if (blocked.length || stop.isPending) return;
        action.mutate(
          {
            path: '/api/project-drives',
            body: {
              id: drive?.id,
              label,
              botIds: selected,
              expectedRevision: drive?.revision ?? 0,
            },
          },
          { onSuccess: (saved) => onSave(saved.id) },
        );
      }}
    >
      <label className="field">
        Drive name
        <input
          required
          maxLength={80}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
      </label>
      <fieldset className="list-group" disabled={action.isPending}>
        <legend className="list-group-head">
          <h4>Bots with access</h4>
        </legend>
        <p className="text-xs text-muted">
          Selected bots can read, edit, and delete everything on the drive, including each other’s
          drafts. Stop a bot’s sandbox before changing its access.
        </p>
        {bots.map((bot) => {
          const other = drives.find(
            (item) => item.id !== drive?.id && item.botIds.includes(bot.id),
          );
          const mustStop = needsStop(bot) && (selected.includes(bot.id) || changed(bot.id));
          return (
            <div className="list-row" key={bot.id}>
              <label className="workspace-tool-check list-row-main">
                <input
                  type="checkbox"
                  disabled={!!other}
                  checked={selected.includes(bot.id)}
                  onChange={(event) =>
                    setSelected(
                      event.target.checked
                        ? [...selected, bot.id]
                        : selected.filter((id) => id !== bot.id),
                    )
                  }
                />
                <span className="list-row-title">{bot.name}</span>
                {other && <span className="list-row-meta">Assigned to {other.label}</span>}
              </label>
              {mustStop && (
                <div className="list-row-end">
                  <button
                    type="button"
                    className="button small"
                    disabled={stop.isPending || action.isPending}
                    onClick={() =>
                      stop.mutate({
                        path: `/api/bots/${encodeURIComponent(bot.id)}/stop`,
                        body: {},
                        receipt: false,
                      })
                    }
                  >
                    Stop sandbox
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </fieldset>
      {blocked.length > 0 && (
        <p role="status" className="text-xs text-muted">
          Stop the affected sandboxes to save access changes. Stopping a sandbox interrupts its
          current task and pauses its queue.
        </p>
      )}
      {stop.error && (
        <p className="error" role="alert">
          {stop.error.message}
        </p>
      )}
      {action.error && (
        <p className="error" role="alert">
          {action.error.message}
        </p>
      )}
      <div className="settings-save-bar">
        <button
          className="button primary"
          disabled={action.isPending || stop.isPending || blocked.length > 0 || !label.trim()}
        >
          {drive ? 'Save changes' : 'Create drive'}
        </button>
      </div>
    </form>
  );
}
