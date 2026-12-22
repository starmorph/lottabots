import type { ModelProvider } from '../../shared/contracts/model-settings';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { usePrivateApi, usePrivateSession } from './private-session';
import { CopyValue } from './team-setup';

type Link = { id: string; label: string; expiresAt: string };
export type TeamInfo =
  | { owner: false; links: Link[] }
  | {
      owner: true;
      links: Link[];
      team: string;
      members: { name: string; owner: boolean }[];
      provider: ModelProvider | null;
      local: boolean;
      enabled: boolean;
      canManageTasks: boolean;
    };
const path = '/api/team/invitations';
export function useInvitations() {
  const request = usePrivateApi(),
    enabled = usePrivateSession().scope.identity.teamInvitations === true;
  return useQuery({
    enabled,
    queryKey: ['team-invitations'],
    queryFn: () => request<TeamInfo>(path),
    retry: false,
  });
}
export function TeamName({ team }: { team: string }) {
  const request = usePrivateApi(),
    list = useInvitations();
  const [name, setName] = useState(team),
    [editing, setEditing] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function save() {
    if (busy || !name.trim() || name.trim() === team) return;
    setBusy(true);
    setError('');
    try {
      await request(path, { action: 'rename', name: name.trim() });
      await list.refetch({ throwOnError: true });
      setEditing(false);
    } catch {
      setError('Couldn’t confirm the team name. Refresh the team to check it.');
    } finally {
      setBusy(false);
    }
  }
  if (!editing)
    return (
      <button
        className="underline"
        onClick={() => {
          setName(team);
          setError('');
          setEditing(true);
        }}
      >
        Edit team name
      </button>
    );
  return (
    <form
      className="owner-rename"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label className="field">
        Team name
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          maxLength={100}
          disabled={busy}
        />
      </label>
      {name.trim() && name.trim() !== team && (
        <button className="button primary" disabled={busy}>
          Save
        </button>
      )}
      <button className="button" type="button" disabled={busy} onClick={() => setEditing(false)}>
        Cancel
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
export function TeamInvitations({
  manageOnly = false,
  createOnly = false,
  onDone,
}: { manageOnly?: boolean; createOnly?: boolean; onDone?: () => void } = {}) {
  const request = usePrivateApi(),
    list = useInvitations();
  const local = list.data?.owner && list.data.local;
  const [label, setLabel] = useState(''),
    [issued, setIssued] = useState<{ url: string; id: string }>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function update(id?: string) {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      if (id) {
        await request(path, { action: 'revoke', id });
        if (id === issued?.id) setIssued(undefined);
      } else {
        setIssued(
          await request<{ url: string; id: string }>(path, {
            action: 'create',
            label: label.trim(),
          }),
        );
        setLabel('');
      }
      await list.refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to update links.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="team-links">
      {!manageOnly && (
        <>
          <p>
            {local
              ? 'Create a link and open it in a private window on this computer to try joining as a teammate.'
              : 'Create a link for one person and send it privately. Anyone with the link can join once within seven days.'}
          </p>
          {(!createOnly || !issued) && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void update();
              }}
            >
              <label className="field">
                Invitation label
                <input
                  placeholder="Teammate’s name"
                  maxLength={100}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  required
                />
              </label>
              <button className="button primary" disabled={busy || !label.trim()}>
                Create link
              </button>
            </form>
          )}
          {issued && list.data?.links.some((x) => x.id === issued.id) && (
            <div>
              <p role="status">
                {local
                  ? 'Copy this link now and open it in a private window.'
                  : 'Copy this link now. It won’t be shown again.'}
              </p>
              <CopyValue value={issued.url} label="Invitation link" key={issued.id} />
            </div>
          )}
          {createOnly && (
            <button className="button" disabled={busy} onClick={onDone}>
              {issued ? 'Done' : 'Cancel'}
            </button>
          )}
        </>
      )}
      {(error || list.error) && (
        <p className="error" role="alert">
          {error || list.error?.message}
        </p>
      )}
      {!createOnly && (
        <>
          {!manageOnly && <h4>Pending invitations</h4>}
          {list.data?.links.length === 0 && <p>No pending invitations.</p>}
          {list.data?.links.map((link) => (
            <div className="team-link" key={link.id}>
              <div>
                {link.label}
                <small>Expires {new Date(link.expiresAt).toLocaleString()}</small>
              </div>
              <button
                className="button"
                type="button"
                disabled={busy}
                onClick={() => void update(link.id)}
              >
                Revoke
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
