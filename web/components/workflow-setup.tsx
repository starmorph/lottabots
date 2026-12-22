import { EncryptionNotice } from './encryption-notice';
import { encryptProviderKey } from '../lib/key-submission';
import { requiresCheck } from '../../shared/contracts/model-directory';
import { modelShortlist } from '../../shared/contracts/model-shortlist';
import { ProviderModelTest } from './provider-model-test';
import { EnvironmentLink, keyLinks } from './provider-requirements';
import { useState, useRef, useEffect, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, ArrowRight, Info } from 'lucide-react';
import type { WorkflowSetupState } from '../../shared/contracts/workflow-setup';
import type { ModelProvider } from '../../shared/contracts/model-settings';
import type { ModelCatalog } from '../../shared/contracts/model-catalog';
import { ProviderRequirements, needsModelSetup, KeyInstructions } from './provider-requirements';
import { ProviderTrust } from './provider-trust';
import { ProviderLogo, PROVIDER_LABELS } from './provider-logo';
import { usePrivateApi } from './private-session';
import { LoadingLabel } from './loading';
import { Modal } from './ui';
import { ModelTestFailure, syncProvider } from '../lib/provider-sync';
const path = '/api/team/workflow';
const queryKey = ['team-workflow'];
const wait = () => new Promise<void>((resolve) => window.setTimeout(resolve, 2400));
export function workflowPending(state?: WorkflowSetupState | null) {
  return (
    !!state &&
    (['saving', 'building', 'registering'].includes(state.status) ||
      state.connection === 'checking' ||
      state.maintenance === 'updating' ||
      state.maintenance === 'restoring')
  );
}
export function useWorkflowStatus(enabled = true) {
  const request = usePrivateApi(),
    client = useQueryClient();
  const query = useQuery({
    enabled,
    queryKey,
    queryFn: ({ signal }) => request<WorkflowSetupState | null>(path, undefined, signal),
    retry: false,
    refetchInterval: ({ state }) =>
      workflowPending(state.data) && state.dataUpdateCount < 250 && !state.error ? 3000 : false,
  });
  const phase = query.data?.maintenance;
  useEffect(() => {
    if (phase === 'failed' || phase === 'complete') {
      for (const key of ['team-invitations', 'workspace', 'model-catalog'])
        void client.invalidateQueries({ queryKey: [key] });
    }
  }, [client, phase]);
  return query;
}
export function ProviderPicker({
  catalog,
  first = false,
  ids,
  onPick,
  disabled = false,
}: {
  catalog: ModelCatalog;
  first?: boolean;
  ids: readonly ModelProvider[];
  onPick: (id: ModelProvider) => void;
  disabled?: boolean;
}) {
  return (
    <div className="owner-options">
      {ids.map((id) => (
        <button type="button" disabled={disabled} key={id} onClick={() => onPick(id)}>
          <ProviderLogo provider={id} />
          <span>
            <strong>{PROVIDER_LABELS[id]}</strong>
            <small>
              {needsModelSetup(id, catalog, first)
                ? 'Requires setup on the web service'
                : id === 'openai'
                  ? 'OpenAI service account'
                  : id === 'anthropic'
                    ? 'Workload identity or API key in Render'
                    : 'API key · Test a model'}
            </small>
          </span>
          <ChevronRight size={16} />
        </button>
      ))}
    </div>
  );
}

type Props = {
  catalog: ModelCatalog;
  state: WorkflowSetupState;
  available: ModelProvider[];
  initial?: ModelProvider;
  enabled: boolean;
  onClose: () => void;
  onDone: (provider: ModelProvider, updated: boolean) => void;
};
export function ProviderDialog({
  catalog,
  state,
  available,
  initial,
  enabled,
  onClose,
  onDone,
}: Props) {
  const [discovered, setDiscovered] = useState<WorkflowSetupState>();
  const [saved, setSaved] = useState(false);
  const [id, pick] = useState(initial);
  const [phase, setPhase] = useState(''),
    [error, setError] = useState('');
  const [fields, review] = useState<Record<string, FormDataEntryValue>>();
  const [draft, setDraft] = useState<Record<string, string>>();
  const [apiKey, keyMode] = useState(false);
  const client = useQueryClient(),
    request = usePrivateApi();
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const selected = id ?? state.provider;
  const label = PROVIDER_LABELS[selected];
  const identity = selected === 'openai' || selected === 'anthropic';
  const automatic = catalog.mode === 'legacy' && requiresCheck(selected);
  const useCurrentKey =
    automatic &&
    (saved ||
      !!(initial && enabled) ||
      (state.target === selected && state.connection === 'incompatible' && !!state.failedModel));
  const inline =
    state.providerVault === 2 &&
    requiresCheck(selected) &&
    window.location.protocol === 'https:' &&
    !!window.crypto.subtle;
  const start = async (
    mode: 'existing' | 'workload-identity' | 'check',
    testModel?: string,
    key?: string,
    reuse = false,
  ) => {
    if (!id || phase) return;
    setError('');
    setPhase('Checking the Workflow…');
    const send = (payload?: Record<string, unknown>) => request<WorkflowSetupState>(path, payload);
    try {
      let current = testModel && discovered ? discovered : state;
      if (key) {
        setPhase('Encrypting the key…');
        const challenge = await request<unknown>(path, {
          action: 'provider-key-challenge',
          provider: selected,
          revision: current.revision,
        });
        const encrypted = await encryptProviderKey(key, challenge);
        key = undefined;
        setPhase('Saving your team’s API key…');
        current = await send({
          action: 'save-provider-key',
          provider: selected,
          encrypted,
          confirmed: true,
          revision: current.revision,
        });
        setSaved(true);
      }
      if (!enabled && selected !== current.provider) {
        current = await send({ action: 'select', provider: selected, revision: current.revision });
      }
      const update = enabled && mode !== 'check';
      if (mode !== 'check') {
        setPhase(update ? 'Pausing bots and updating the Workflow…' : 'Releasing your Workflow…');
        current = await send({
          ...(update ? { action: 'update-connection' } : {}),
          provider: selected,
          revision: current.revision,
          fields: mode === 'existing' ? {} : fields,
          mode,
          confirmed: true,
        });
        const revision = current.revision;
        for (let n = 0; n < 240 && workflowPending(current); n++) {
          setPhase(
            current.maintenance === 'restoring'
              ? 'Bringing bots back online…'
              : current.connection === 'checking'
                ? 'Checking ' + label + ' access…'
                : current.status === 'registering'
                  ? 'Registering the Workflow…'
                  : 'Updating the Workflow…',
          );
          await wait();
          if (!active.current) return;
          current = await send();
          if (current.target !== selected || (!update && current.revision !== revision))
            throw Error('The Workflow changed. Refresh your provider list.');
        }
        if (
          current.status !== 'ready' ||
          (update && (current.maintenance !== 'complete' || current.connection !== 'verified'))
        )
          throw Error(
            'Could not confirm the update. Review the Workflow in Render before making another change.',
          );
      }
      if (!update) {
        setPhase(
          reuse
            ? 'Connecting ' + testModel + ' using the verified result…'
            : testModel
              ? 'Testing ' + testModel + ' with simulated tools…'
              : 'Checking ' + label + ' access and loading models…',
        );
        const result = await syncProvider(
          selected,
          current,
          send,
          wait,
          enabled && (!automatic || !!testModel),
          testModel,
          reuse,
        );
        if (automatic && !testModel) {
          const ids = modelShortlist(result.directory?.ids ?? []);
          if (!ids.length)
            throw Error('No compatible models found. Check model permissions with ' + label + '.');
          setDiscovered(result);
          await refresh();
          return;
        }
      }
      await refresh();
      if (active.current) onDone(selected, update);
    } catch (e) {
      if (e instanceof ModelTestFailure) {
        setDiscovered(e.state);
      } else {
        setDiscovered(undefined);
        setError(
          e instanceof Error ? e.message : 'Check the Workflow in Render before continuing.',
        );
      }
      await refresh();
    } finally {
      if (active.current) setPhase('');
    }
  };
  async function refresh() {
    await Promise.all(
      ['team-workflow', 'team-invitations', 'model-catalog', 'model-settings', 'workspace'].map(
        (k) => client.invalidateQueries({ queryKey: [k] }),
      ),
    );
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    e.stopPropagation();
    const values: Record<string, string> = {};
    for (const [name, value] of new FormData(e.currentTarget)) {
      if (typeof value === 'string') values[name] = value;
    }
    setDraft(values);
    review(values);
    setError('');
  }
  const title = !id ? 'Add a provider' : (initial && enabled ? 'Update ' : 'Connect ') + label;
  const close = () => {
    if (!phase) onClose();
  };
  return (
    <Modal title={title} className="owner-dialog" onClose={close}>
      <div className="workflow-setup" key={id}>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {!phase && workflowPending(state) ? (
          <div role="status">
            <LoadingLabel>Waiting for the current provider check to finish…</LoadingLabel>
          </div>
        ) : !id ? (
          <ProviderPicker catalog={catalog} ids={available} onPick={pick} />
        ) : phase ? (
          <div className="workflow-progress">
            <div role="status">
              <LoadingLabel>{phase}</LoadingLabel>
              <small>This page updates automatically.</small>
            </div>
          </div>
        ) : discovered ? (
          <ProviderModelTest
            result={discovered}
            saved={saved}
            searchAvailable={!!catalog.sharedSearchAvailable}
            onTest={(model, reuse) => void start('check', model, undefined, reuse)}
            onSettings={() => {
              setDiscovered(undefined);
              setError('');
            }}
          />
        ) : needsModelSetup(selected, catalog, !enabled && state.canSwitch) ? (
          <ProviderRequirements provider={selected} state={state} onClose={onClose} />
        ) : (
          <>
            <div className="workflow-context">
              <ProviderLogo provider={selected} />
              <strong>{state.slug}</strong>
            </div>
            {fields ? (
              <>
                <h3>Review changes</h3>
                <p>
                  Save the {label} IDs on <strong>{state.slug}</strong>, release the Workflow and
                  verify access. The check can incur compute charges. It sends no prompt.
                </p>
                {enabled && (
                  <div className="update-note">
                    <Info size={17} />
                    <div>
                      <strong>Bots will pause briefly for everyone</strong>
                      <p>
                        We’ll check for active work first. Once the new connection is verified, bots
                        come back online automatically. Your team default stays the same.
                      </p>
                    </div>
                  </div>
                )}
                <div className="workflow-buttons">
                  <button className="button" onClick={() => review(undefined)}>
                    Back
                  </button>
                  <button
                    className="button primary"
                    disabled={workflowPending(state)}
                    onClick={() => void start('workload-identity')}
                  >
                    {initial && enabled ? 'Update connection' : 'Connect ' + label}
                    <ArrowRight size={16} />
                  </button>
                </div>
              </>
            ) : (
              <>
                {(useCurrentKey || inline) && (
                  <button
                    type="button"
                    className={useCurrentKey ? 'button primary' : 'button'}
                    disabled={workflowPending(state)}
                    onClick={() => void start('check')}
                  >
                    {useCurrentKey
                      ? 'Find models with the current key'
                      : 'Find models with an existing key'}
                  </button>
                )}
                {inline && requiresCheck(selected) && (
                  <details open={!useCurrentKey} className="connection-options">
                    <summary>
                      {useCurrentKey ? 'Replace the team API key' : 'Add a team API key'}
                    </summary>
                    <form
                      method="post"
                      autoComplete="off"
                      className="workflow-setup"
                      onSubmit={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const field = e.currentTarget.querySelector('input');
                        if (!field) return;
                        const key = field.value.trim();
                        field.value = '';
                        if (key) void start(enabled ? 'check' : 'existing', undefined, key);
                      }}
                    >
                      <p>
                        Your team can use {label} without seeing the key. LottaBots stores it in
                        OpenBao, a private vault set up automatically in your Render workspace.
                      </p>
                      <label>
                        {label} API key
                        <input
                          type="password"
                          autoComplete="new-password"
                          spellCheck={false}
                          required
                          minLength={16}
                          maxLength={1024}
                        />
                      </label>
                      <div className="provider-key-help">
                        <EncryptionNotice />
                        <a
                          className="setup-destination"
                          href={keyLinks[selected]}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Get a key from {selected === 'gemini' ? 'Google AI Studio' : 'OpenRouter'}{' '}
                          ↗
                        </a>
                      </div>
                      <p>
                        The app briefly decrypts the key to save it. The Workflow retrieves it from
                        the vault when it calls {label}.
                      </p>
                      <small>
                        Saving replaces the team’s {label} key even if the check fails.{' '}
                        {enabled
                          ? 'Bots use it on their next request.'
                          : 'We’ll release the Workflow for your first connection.'}{' '}
                        Checking access sends no prompt.
                      </small>
                      <button className="button primary" type="submit">
                        {enabled ? 'Save and find models' : 'Save, release and find models'}
                      </button>
                    </form>
                  </details>
                )}
                {!inline && !useCurrentKey && (
                  <details className="connection-options">
                    <summary>Already configured in Render?</summary>
                    <p>
                      Check {label} on the released Workflow and load its models for your team. This
                      runs a short Workflow check without sending a prompt.
                    </p>
                    <button
                      className="button"
                      disabled={workflowPending(state)}
                      onClick={() => void start('check')}
                    >
                      Check connection
                    </button>
                  </details>
                )}
                {selected === 'anthropic' && (
                  <button className="underline" onClick={() => keyMode(!apiKey)}>
                    {apiKey ? 'Use workload identity' : 'Use an API key in Render'}
                  </button>
                )}
                {identity && !apiKey ? (
                  <form method="post" autoComplete="off" onSubmit={submit}>
                    <ProviderTrust
                      draft={draft}
                      provider={selected === 'openai' ? 'openai' : 'anthropic'}
                      state={
                        state.target && state.target !== selected
                          ? { ...state, subject: undefined }
                          : state
                      }
                    />
                  </form>
                ) : (
                  <>
                    {inline ? (
                      <details className="connection-options">
                        <summary>Use a Workflow environment variable</summary>
                        <p>
                          Add <code>{selected.toUpperCase()}_API_KEY</code> and release the Workflow
                          in Render. Return here to check the connection. If you saved a team API
                          key here, the Workflow uses that key instead.
                        </p>
                        <EnvironmentLink state={state} />
                      </details>
                    ) : (
                      <>
                        {selected !== 'openai' && (
                          <KeyInstructions provider={selected} state={state} />
                        )}
                        <p>
                          {enabled
                            ? 'Save and release the Workflow in Render, then return here.'
                            : 'Save the variables in Render, then return here to release the Workflow.'}{' '}
                          Keep keys out of Bot Hub.
                        </p>
                        <button
                          className="button primary"
                          disabled={workflowPending(state)}
                          onClick={() => void start(enabled ? 'check' : 'existing')}
                        >
                          {enabled ? 'Check connection' : 'Release and check connection'}
                        </button>
                      </>
                    )}
                  </>
                )}
                {!enabled && selected === 'openai' && (
                  <details>
                    <summary>IDs saved in Render but not released?</summary>
                    <button className="button" onClick={() => void start('existing')}>
                      Release and check connection
                    </button>
                  </details>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
