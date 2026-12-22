import { useQueryClient } from '@tanstack/react-query';
import { usePrivateApi } from './private-session';
import { useId, useState } from 'react';
import {
  ArrowLeft,
  Users,
  ChevronDown,
  Bot,
  RefreshCw,
  Plus,
  CircleCheck,
  Settings2,
} from 'lucide-react';
import type { TeamSetupTab } from '../lib/team-setup';
import type { useCollapsedSections } from '../lib/collapsed-sections';
import { MODEL_PROVIDERS, type ModelProvider } from '../../shared/contracts/model-settings';
import { TeamName, TeamInvitations, type TeamInfo, type useInvitations } from './team-invitations';
import { ProviderRow, useProviderSync } from './refresh-models';
import {
  ProviderPicker,
  ProviderDialog,
  useWorkflowStatus,
  workflowPending,
} from './workflow-setup';
import { TeamModel } from './team-model';
import { useModelCatalog } from './model-settings';
import { PROVIDER_LABELS } from './provider-logo';
import { Logo, Modal } from './ui';
import { LoadingLabel } from './loading';
import './team-admin.css';
const credentials: Record<ModelProvider, string> = {
  openai:
    'Use workload identity. Set OPENAI_IDENTITY_PROVIDER_ID and OPENAI_SERVICE_ACCOUNT_ID. Render supplies the token file.',
  anthropic:
    'Set ANTHROPIC_AUTH_MODE to api-key and add ANTHROPIC_API_KEY, or configure workload identity.',
  gemini: 'Ask the deployer to verify a Gemini model for bot tools before adding GEMINI_API_KEY.',
  openrouter:
    'Ask the deployer to verify an OpenRouter model and its route before adding OPENROUTER_API_KEY.',
};
type Owner = Extract<TeamInfo, { owner: true }>;

function KeyPermissions() {
  return (
    <details className="render-key-help">
      <summary>Render API key permissions</summary>
      <p>
        The web app and Workflow share one workspace key by default. In{' '}
        <a
          href="https://dashboard.render.com/u/settings#api-keys"
          target="_blank"
          rel="noopener noreferrer"
        >
          Account Settings → API Keys
        </a>
        , use the gear next to your installation key to edit permissions. Save changes on the same
        key.
      </p>
      <dl>
        <dt>Services</dt>
        <dd>Read (recommended for automatic environment detection)</dd>
        <dt>Workflows</dt>
        <dd>Read &amp; write</dd>
        <dt>Workflow secrets</dt>
        <dd>Read &amp; write</dd>
        <dt>Run workflow tasks</dt>
        <dd>Run</dd>
        <dt>Sandbox lifecycle and snapshots</dt>
        <dd>Read &amp; write</dd>
        <dt>Sandbox execution and file transfer</dt>
        <dd>Execute</dd>
        <dt>Manage sandbox credentials</dt>
        <dd>Write</dd>
      </dl>
      <p>
        Only grant the last permission if you want to manage bot credentials. Keep your Render key
        in the Dashboard.
      </p>
    </details>
  );
}

type Sections = ReturnType<typeof useCollapsedSections>;
type Tab = Exclude<TeamSetupTab, 'tasks'>;
export function TeamSetupButton({
  compact = false,
  sections,
  onClick,
  tab,
}: {
  compact?: boolean;
  sections: Sections;
  onClick: (tab: Tab) => void;
  tab?: Tab;
}) {
  const open = !sections.collapsed.has('team-settings'),
    region = useId();
  if (compact)
    return (
      <button
        className="owner-entry"
        title="Team settings"
        aria-label="Team settings"
        onClick={() => onClick('providers')}
      >
        <Settings2 size={17} />
      </button>
    );
  return (
    <nav className="team-nav" aria-label="Team settings">
      <button
        className="team-toggle"
        aria-controls={region}
        aria-expanded={open}
        onClick={() => sections.toggle('team-settings')}
      >
        Team settings <ChevronDown size={15} />
      </button>
      <div id={region} hidden={!open}>
        <button
          aria-current={tab === 'providers' ? 'page' : undefined}
          onClick={() => onClick('providers')}
        >
          <Bot size={17} />
          Model providers
        </button>
        <button aria-current={tab === 'team' ? 'page' : undefined} onClick={() => onClick('team')}>
          <Users size={17} />
          Teammates
        </button>
      </div>
    </nav>
  );
}
function Providers({ info, finish, skip }: { info: Owner; finish: () => void; skip: () => void }) {
  const managed = !!info.provider && info.canManageTasks && !info.local;
  const query = useWorkflowStatus(managed),
    catalog = useModelCatalog(managed),
    sync = useProviderSync();
  const [dialog, show] = useState<ModelProvider | 'add' | 'default'>(),
    [notice, say] = useState(''),
    [choose, setChoose] = useState(true);
  const state = query.data;
  if (info.local)
    return (
      <section className="owner-card">
        <h2>Model providers</h2>
        <p>Connect a provider on your deployed site. You can try invitations here.</p>
      </section>
    );
  if (managed && (query.isPending || catalog.isPending))
    return <LoadingLabel>Loading providers…</LoadingLabel>;
  if (managed && (query.isError || catalog.isError))
    return (
      <p role="alert">
        Couldn’t load providers. Check your Render key permissions.{' '}
        <button
          className="underline"
          onClick={() => {
            void query.refetch();
            void catalog.refetch();
          }}
        >
          Try again
        </button>
      </p>
    );
  if (!managed || !state || !catalog.data)
    return (
      <section className="owner-card">
        <h2>Model providers</h2>
        <p>
          Manage your Workflow in the{' '}
          <a href="https://dashboard.render.com/" target="_blank" rel="noopener noreferrer">
            Render Dashboard
          </a>
          . {info.provider && credentials[info.provider]}
        </p>
        {!info.enabled && info.canManageTasks && <ManualFinish finish={finish} />}
        <KeyPermissions />
      </section>
    );
  const data = catalog.data;
  const primary = state.provider;
  const connected = [
    primary,
    ...MODEL_PROVIDERS.filter((p) => p !== primary && !!data.directories?.[p]),
  ];
  const available = MODEL_PROVIDERS.filter((p) => !connected.includes(p));
  const pending = workflowPending(state);
  const verified =
    !info.enabled &&
    state.connection === 'verified' &&
    state.target === primary &&
    (data.mode !== 'legacy' ||
      !['gemini', 'openrouter'].includes(primary) ||
      !!state.directory?.checks?.length) &&
    !pending &&
    state.maintenance !== 'failed';
  const disabled = pending || sync.isPending;
  function done(provider: ModelProvider, updated: boolean) {
    show(undefined);
    setChoose(true);
    say(
      PROVIDER_LABELS[provider] +
        (updated ? ' updated. Bots are back online.' : ' connected. Models saved for your team.'),
    );
  }
  return (
    <>
      {state.maintenance === 'failed' && (
        <p role="alert" className="error">
          We couldn’t confirm the connection update. Check the release in Render.{' '}
          {!info.enabled && 'Bots are off. Verify your default provider again to finish setup.'}
        </p>
      )}
      {pending && !dialog && (
        <div role="status">
          <LoadingLabel>Checking the Workflow…</LoadingLabel>{' '}
          <button className="underline" onClick={() => void query.refetch()}>
            Check status
          </button>
        </div>
      )}
      {!info.enabled ? (
        verified && choose ? (
          <section className="owner-card">
            <TeamModel state={state} catalog={data} first onCancel={skip} onDone={finish} />
            <button className="underline mt-4" onClick={() => setChoose(false)}>
              Choose another provider
            </button>
          </section>
        ) : (
          <section className="owner-card">
            <small>Team setup · 1 of 2</small>
            <h2>Connect a model provider</h2>
            <p>Start with one provider. You can add others later.</p>
            <ProviderPicker
              catalog={data}
              first={state.canSwitch}
              ids={state.canSwitch ? MODEL_PROVIDERS : [primary]}
              disabled={disabled}
              onPick={show}
            />
            <button className="underline" onClick={skip}>
              Skip for now
            </button>
          </section>
        )
      ) : (
        <>
          <div className="owner-count">
            <h2>Provider connections</h2>
            {state.canSwitch && available.length > 0 && (
              <button className="button primary" disabled={disabled} onClick={() => show('add')}>
                <Plus size={16} />
                Add provider
              </button>
            )}
          </div>
          <p>Manage the models available to everyone on your team.</p>
          {notice && (
            <p className="provider-notice" role="status">
              <CircleCheck size={16} />
              {notice}
            </p>
          )}
          <ul className="owner-card provider-list">
            {connected.map((provider) => (
              <ProviderRow
                key={provider}
                provider={provider}
                primary={primary === provider}
                catalog={data}
                disabled={disabled}
                sync={sync}
                edit={() => show(provider)}
                refresh={() => {
                  say('');
                  sync.mutate({ provider, state, adding: false });
                }}
              />
            ))}
          </ul>
          <div className="owner-count default-summary">
            <div>
              <h3>Team default</h3>
              <p>
                {PROVIDER_LABELS[primary]}
                {state.defaultModel && ' · ' + state.defaultModel}
              </p>
            </div>
            {state.canSwitch && (
              <button className="button" disabled={disabled} onClick={() => show('default')}>
                Change default
              </button>
            )}
          </div>
        </>
      )}
      <KeyPermissions />
      {dialog === 'default' ? (
        <Modal title="Change team default" onClose={() => show(undefined)} className="owner-dialog">
          <TeamModel
            first={false}
            state={state}
            catalog={data}
            onCancel={() => show(undefined)}
            onDone={() => {
              show(undefined);
              say('Team default saved.');
            }}
          />
        </Modal>
      ) : (
        dialog && (
          <ProviderDialog
            catalog={data}
            state={state}
            initial={dialog === 'add' ? undefined : dialog}
            available={available}
            enabled={info.enabled}
            onClose={() => show(undefined)}
            onDone={done}
          />
        )
      )}
    </>
  );
}
function ManualFinish({ finish }: { finish: () => void }) {
  const api = usePrivateApi(),
    client = useQueryClient();
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try {
      await api('/api/team/tasks', { enabled: true, confirmed: true });
      await Promise.all(
        ['team-invitations', 'workspace'].map((k) => client.invalidateQueries({ queryKey: [k] })),
      );
      finish();
    } catch {
      setError('Could not confirm setup. Check your Workflow and refresh Team settings.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <p>
        Verify the released Workflow before finishing setup. Everyone on the team will be able to
        incur model, Workflow and sandbox charges.
      </p>
      <button className="button primary" disabled={busy} onClick={() => void save()}>
        Finish setup
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
export function TeamAdmin({
  team,
  sections,
  starter,
  tab,
  setTab,
  onClose,
}: {
  team: ReturnType<typeof useInvitations>;
  sections: Sections;
  starter?: { open: () => void };
  tab: Tab;
  setTab: (tab: Tab) => void;
  onClose: () => void;
}) {
  const info = team.data;
  const [invite, setInvite] = useState(false);
  return (
    <div className="owner-screen">
      <header>
        <Logo />
        <button className="button" onClick={onClose}>
          <ArrowLeft size={16} />
          Open Bot Hub
        </button>
      </header>
      {team.isPending ? (
        <main role="status">Opening Team settings…</main>
      ) : !info ? (
        <main role="alert">
          Couldn’t load team settings.{' '}
          <button className="underline" onClick={() => void team.refetch()}>
            Try again
          </button>
        </main>
      ) : !info.owner ? (
        <main>Only the team owner can manage these settings.</main>
      ) : (
        <div className="owner-layout">
          <aside>
            <div className="owner-heading">
              <strong>{info.team}</strong>
              <TeamName team={info.team} />
            </div>
            <TeamSetupButton sections={sections} tab={tab} onClick={setTab} />
          </aside>
          <div className="owner-content">
            <div className="owner-breadcrumb">
              Team settings / {tab === 'team' ? 'Teammates' : 'Model providers'}
            </div>
            <main>
              {tab === 'providers' ? (
                <Providers info={info} finish={starter?.open ?? onClose} skip={onClose} />
              ) : (
                <>
                  <div className="owner-count">
                    <h2>Members ({info.members.length})</h2>
                    <button className="button primary" onClick={() => setInvite(true)}>
                      <Plus size={16} />
                      Invite teammate
                    </button>
                  </div>
                  <p>Invite one person per link. They can join without a Render account.</p>
                  <ul className="owner-card members">
                    {info.members.map((person, i) => (
                      <li className="owner-member" key={i}>
                        <strong>{person.name}</strong>
                        <small>{person.owner ? 'Owner · You' : 'Member'}</small>
                      </li>
                    ))}
                  </ul>
                  <div className="owner-count">
                    <h3>Pending invitations ({info.links.length})</h3>
                    <button
                      className="icon-button"
                      disabled={team.isFetching}
                      aria-label="Refresh team"
                      onClick={() => void team.refetch()}
                    >
                      <RefreshCw size={16} />
                    </button>
                  </div>
                  <section className="owner-card">
                    <TeamInvitations manageOnly />
                  </section>
                  <p>
                    {info.enabled
                      ? 'Members can run bots and incur model, Workflow and sandbox charges.'
                      : 'People can join now. They’ll be able to run bots once you finish setup.'}
                  </p>
                  {invite && (
                    <Modal
                      title="Invite a teammate"
                      className="owner-dialog"
                      onClose={() => setInvite(false)}
                    >
                      <TeamInvitations createOnly onDone={() => setInvite(false)} />
                    </Modal>
                  )}
                </>
              )}
            </main>
          </div>
        </div>
      )}
    </div>
  );
}
