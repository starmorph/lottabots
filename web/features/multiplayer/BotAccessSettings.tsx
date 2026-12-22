import { BOT_INSTRUCTIONS_MAX_LENGTH, botInstructionsWarning } from '../../../shared/contracts/bot-instructions.ts';
import { SelectField } from '../../components/select-field';
import { useId, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Building2, LockKeyhole, UsersRound } from 'lucide-react';
import type { MultiplayerPerson, MultiplayerPolicy } from '../../../shared/contracts/multiplayer.ts';
import { MULTIPLAYER_GUEST_TOOLS } from '../../../shared/contracts/multiplayer.ts';
import { CORE_TOOL_CATALOG } from '../../../shared/contracts/tool-capability.ts';
import { Avatar } from '../../components/ui';
import { LoadingLabel } from '../../components/loading';
import { usePrivateSession } from '../../components/private-session';
import {
  accessLost,
  useMultiplayerDirectory,
  useMultiplayerPeople,
  useMultiplayerSettings,
  useMultiplayerState,
  useRefreshMultiplayer,
} from './queries';
import { useRequestIdentity } from './use-request-identity';
import { accessLabel, visibilityLabel } from './presentation';
import './multiplayer.css';

export function BotAccessSettings({ botId, initialPerson }: { botId: string; initialPerson?: MultiplayerPerson }) {
  const warningId = useId();
  const { scope } = usePrivateSession(),
    state = useMultiplayerState(),
    settings = useMultiplayerSettings(botId, state.data?.enabled === true && !!state.data.company),
    refresh = useRefreshMultiplayer(),
    identities = useRequestIdentity();
  const [edit, setEdit] = useState<{ revision: number; policy: MultiplayerPolicy } | null>(null),
    [person, setPerson] = useState(initialPerson?.id ?? ''),
    [inviteAccess, setInviteAccess] = useState<'chat' | 'request'>('request'),
    [peopleSearch, setPeopleSearch] = useState(initialPerson?.label ?? ''),
    [notice, setNotice] = useState('');
  const people = useMultiplayerPeople(
      peopleSearch,
      state.data?.enabled === true && !!state.data.company,
    ),
    directory = useMultiplayerDirectory('', state.data?.enabled === true && !!state.data.company);
  const action = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) =>
      scope.json<unknown>(path, body),
    onSuccess: async () => {
      scope.assertActive();
      await refresh();
    },
    retry: false,
  });
  if (state.data && (!state.data.enabled || !state.data.company))
    return (
      <div className="bot-settings-section-heading">
        <h3>Access &amp; collaboration</h3>
        <p>{state.data.reason || 'Company collaboration is not available for this account.'}</p>
      </div>
    );
  if (settings.isPending)
    return (
      <p role="status">
        <LoadingLabel>Loading access…</LoadingLabel>
      </p>
    );
  if (settings.error || !settings.data)
    return (
      <div role="alert">
        <p>{settings.error?.message || 'Could not load access settings.'}</p>
        <button type="button" className="button" onClick={() => void settings.refetch()}>
          Try again
        </button>
      </div>
    );
  const current = settings.data,
    policy = edit?.policy ?? current.policy,
    busy = action.isPending;
  const instructionWarning = botInstructionsWarning(policy.sharedInstructions);
  const change = (patch: Partial<MultiplayerPolicy>) => {
    setNotice('');
    setEdit((previous) => ({
      revision: previous?.revision ?? current.bot.policyRevision,
      policy: { ...(previous?.policy ?? current.policy), ...patch },
    }));
  };
  const allPeers = [...(state.data?.ownedBots ?? []), ...(directory.data?.bots ?? [])].filter(
    (bot, index, bots) =>
      bot.id !== botId && bots.findIndex((other) => other.id === bot.id) === index,
  );
  async function save() {
    if (!edit) return;
    setNotice('');
    try {
      await action.mutateAsync({
        path: `/api/multiplayer/bots/${encodeURIComponent(botId)}/policy`,
        body: { expectedRevision: edit.revision, policy: edit.policy },
      });
      setEdit(null);
      setNotice('Access settings saved.');
    } catch {
      /* Preserve the draft for review or explicit retry. */
    }
  }
  async function invite() {
    if (!person || people.error || !people.data?.people.some((value) => value.id === person)) return;
    const payload = { userId: person, access: inviteAccess },
      requestId = identities.get('invite', payload);
    setNotice('');
    try {
      await action.mutateAsync({
        path: `/api/multiplayer/bots/${encodeURIComponent(botId)}/invitations`,
        body: { ...payload, requestId },
      });
      identities.clear('invite');
      setPerson('');
      setNotice('Invitation sent.');
    } catch {
      /* Retain the exact invitation identity on an uncertain result. */
    }
  }
  const revoke = async (path: string) => {
    setNotice('');
    try {
      await action.mutateAsync({ path, body: {} });
      setNotice('Access revoked.');
    } catch {
      /* Mutation error is shown below. */
    }
  };
  return (
    <div className="multiplayer-settings">
      <div className="bot-settings-section-heading">
        <h3>Access &amp; collaboration</h3>
        <p>Private by default. You can view every conversation and request handled by your bot.</p>
      </div>
      <fieldset disabled={busy}>
        <legend>Who can find and use this bot?</legend>
        <div className="multiplayer-options" role="group" aria-label="Bot visibility">
          {(
            [
              { value: 'private', label: 'Private', detail: 'Only you', icon: LockKeyhole },
              { value: 'invited', label: 'Invited people', detail: 'Explicit invitations', icon: UsersRound },
              { value: 'company', label: 'Company', detail: 'Listed in company search', icon: Building2 },
            ] as const
          ).map((option) => (
            <button
              type="button"
              key={option.value}
              aria-pressed={policy.visibility === option.value}
              onClick={() =>
                change({
                  visibility: option.value,
                  ...(option.value === 'private' ? { incoming: false } : {}),
                })
              }
            >
              <strong className="multiplayer-option-title"><option.icon size={17} strokeWidth={1.75} aria-hidden="true"/>{option.label}</strong>
              <span>{option.detail}</span>
            </button>
          ))}
        </div>
      </fieldset>
      {policy.visibility !== 'private' && (
        <>
          <SelectField
            label="What can people do?"
            value={policy.access}
            disabled={busy}
            options={[
              { value: 'request', label: 'Requests only', description: 'You approve each request' },
              {
                value: 'chat',
                label: 'Start conversations',
                description: 'The owner can view every conversation',
              },
            ]}
            onChange={(value) => {
              if (value === 'chat' || value === 'request') change({ access: value });
            }}
          />
          <label className="field">
            Directory description
            <textarea
              rows={2}
              maxLength={500}
              value={policy.description}
              disabled={busy}
              onChange={(event) => change({ description: event.target.value })}
              placeholder="What can this bot help coworkers with?"
            />
          </label>
          <label className="field">
            Instructions for shared conversations
            <textarea
              rows={5}
              maxLength={BOT_INSTRUCTIONS_MAX_LENGTH}
              aria-describedby={instructionWarning ? warningId : undefined}
              value={policy.sharedInstructions}
              disabled={busy}
              onChange={(event) => change({ sharedInstructions: event.target.value })}
              placeholder="Describe how this bot should help other people."
            />
            {instructionWarning && <span id={warningId} className="text-sm text-muted" role="status">{instructionWarning}</span>}
          </label>
          <p className="multiplayer-help">
            These instructions are separate from your personal bot instructions. Guests do not
            inherit your conversation history, notes, files, connections, or secrets.
          </p>
          <details className="multiplayer-tools">
            <summary>Tools for shared conversations · {policy.guestTools.length} enabled</summary>
            <p className="multiplayer-help">
              Tools run in each shared conversation’s separate workspace. No tools are enabled by
              default.
            </p>
            {MULTIPLAYER_GUEST_TOOLS.map((id) => {
              const tool = CORE_TOOL_CATALOG.find((item) => item.id === id);
              return (
                <label className="multiplayer-check" key={id}>
                  <input
                    type="checkbox"
                    checked={policy.guestTools.includes(id)}
                    disabled={busy}
                    onChange={(event) =>
                      change({
                        guestTools: event.target.checked
                          ? [...policy.guestTools, id]
                          : policy.guestTools.filter((value) => value !== id),
                      })
                    }
                  />
                  <span>{tool?.label ?? id}</span>
                </label>
              );
            })}
          </details>
        </>
      )}
      <fieldset disabled={busy}>
        <SelectField
          label="Which bots can it ask for help?"
          value={policy.outgoing}
          disabled={busy}
          options={[
            { value: 'off', label: 'None · isolated' },
            { value: 'own', label: 'Your own bots' },
            { value: 'selected', label: 'Selected bots' },
            { value: 'company', label: 'Available company bots' },
          ]}
          onChange={(value) => {
            if (value === 'off' || value === 'own' || value === 'selected' || value === 'company')
              change({ outgoing: value });
          }}
        />
        <p className="multiplayer-help">
          You approve a model’s proposed request to a coworker’s bot and its selected attachments
          before sending. This does not make your own bot public.
        </p>
      </fieldset>
      {policy.outgoing === 'selected' && (
        <div className="multiplayer-peer-list" aria-label="Approved bots">
          {directory.error && (
            <p role="alert">Could not load company bots: {directory.error.message}</p>
          )}
          {allPeers.length ? (
            allPeers.map((peer) => (
              <label className="multiplayer-check" key={peer.id}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={policy.allowedBotIds.includes(peer.id)}
                  onChange={(event) =>
                    change({
                      allowedBotIds: event.target.checked
                        ? [...new Set([...policy.allowedBotIds, peer.id])]
                        : policy.allowedBotIds.filter((id) => id !== peer.id),
                    })
                  }
                />
                <Avatar name={peer.name} botId={peer.id} config={peer.avatar} decorative />
                <span>
                  {peer.name}
                  <small>Managed by {peer.owner.label}</small>
                </span>
              </label>
            ))
          ) : (
            <p className="multiplayer-help">No other eligible bots are available yet.</p>
          )}
        </div>
      )}
      <label className="multiplayer-check">
        <input
          type="checkbox"
          disabled={busy || policy.visibility === 'private'}
          checked={policy.incoming}
          onChange={(event) => change({ incoming: event.target.checked })}
        />
        <span>
          Accept requests from other people’s bots
          <small>
            Requires invited or company visibility. You approve incoming requests before execution.
          </small>
        </span>
      </label>
      <div className="multiplayer-disclosure">
        <UsersRound size={17} aria-hidden="true" />
        <p>
          You can see every guest conversation. Guests see their own threads and threads you
          explicitly share with them—not your past conversations or other guests’ threads.
        </p>
      </div>
      <div className="multiplayer-save">
        <span className="multiplayer-help">
          {edit
            ? 'Unsaved changes'
            : `${visibilityLabel(current.bot)} · ${accessLabel(current.bot)}`}
        </span>
        <button
          type="button"
          className="button"
          disabled={busy || !edit}
          onClick={() => {
            setEdit(null);
            action.reset();
          }}
        >
          Discard
        </button>
        <button
          type="button"
          className="button primary"
          disabled={busy || !edit}
          onClick={() => void save()}
        >
          {busy ? <LoadingLabel>Saving…</LoadingLabel> : 'Save access'}
        </button>
      </div>
      <section className="multiplayer-members">
        <h4>People with access</h4>
        {current.members.length ? (
          current.members.map((member) => (
            <div className="multiplayer-person-row" key={member.user.id}>
              <span>
                {member.user.label}
                <small>{member.access === 'chat' ? 'Can chat' : 'Requests only'}</small>
              </span>
              <button
                type="button"
                className="button small"
                disabled={busy}
                onClick={() =>
                  void revoke(
                    `/api/multiplayer/bots/${encodeURIComponent(botId)}/members/${encodeURIComponent(member.user.id)}/revoke`,
                  )
                }
              >
                Remove access
              </button>
            </div>
          ))
        ) : (
          <p className="multiplayer-help">
            No individual members.{' '}
            {current.policy.visibility === 'company'
              ? 'Company members can join from the directory.'
              : 'Invite coworkers after saving invited visibility.'}
          </p>
        )}
        {current.invitations
          .filter((invite) => invite.status === 'pending')
          .map((invite) => (
            <div className="multiplayer-person-row" key={invite.id}>
              <span>
                {invite.invitee.label}
                <small>Invited · expires {new Date(invite.expiresAt).toLocaleDateString()}</small>
              </span>
              <button
                type="button"
                className="button small"
                disabled={busy}
                onClick={() =>
                  void revoke(
                    `/api/multiplayer/invitations/${encodeURIComponent(invite.id)}/revoke`,
                  )
                }
              >
                Revoke invitation
              </button>
            </div>
          ))}
        {current.policy.visibility !== 'private' && (
          <div className="multiplayer-invite">
            <label className="field">
              Find a coworker
              <input
                value={peopleSearch}
                onChange={(event) => setPeopleSearch(event.target.value)}
                placeholder="Search company people"
              />
            </label>
            <SelectField
              label="Person"
              value={person}
              disabled={busy}
              onChange={setPerson}
              options={[
                { value: '', label: 'Select a person' },
                ...(people.error ? [] : (people.data?.people ?? []))
                  .filter((value) => value.id !== current.bot.owner.id)
                  .map((value) => ({ value: value.id, label: value.label })),
              ]}
            />
            <SelectField
              label="Access"
              value={inviteAccess}
              disabled={busy}
              onChange={(value) => {
                if (value === 'chat' || value === 'request') setInviteAccess(value);
              }}
              options={[
                { value: 'request', label: 'Requests only' },
                { value: 'chat', label: 'Can chat' },
              ]}
            />
            {people.error && (
              <p role="alert" className="error">
                {people.error.message}
              </p>
            )}
            <button
              type="button"
              className="button"
              disabled={busy || !person || !!people.error || !people.data?.people.some((value) => value.id === person)}
              onClick={() => void invite()}
            >
              Send invitation
            </button>
          </div>
        )}
      </section>
      {action.error && (
        <p role="alert" className="error">
          {accessLost(action.error)
            ? 'Your permission to manage this bot changed. Reopen settings to refresh access.'
            : action.error.message}
          <button
            type="button"
            className="button small"
            onClick={() => {
              setEdit(null);
              action.reset();
              void settings.refetch();
            }}
          >
            Reload latest settings
          </button>
        </p>
      )}
      {notice && (
        <p role="status" className="multiplayer-help">
          {notice}
        </p>
      )}
    </div>
  );
}
