import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, RefreshCw, ChevronDown, Check, Settings2 } from 'lucide-react';
import { modelChoices } from '../../shared/contracts/model-choices';
import type { ModelCatalog } from '../../shared/contracts/model-catalog';
import type { ModelProvider } from '../../shared/contracts/model-settings';
import type { WorkflowSetupState } from '../../shared/contracts/workflow-setup';
import { syncProvider } from '../lib/provider-sync';
import { usePrivateApi } from './private-session';
import { ProviderLogo, PROVIDER_LABELS } from './provider-logo';
import { LoadingLabel } from './loading';

export function useProviderSync() {
  const client = useQueryClient();
  const request = usePrivateApi();
  return useMutation({
    retry: false,
    mutationFn: async ({
      provider,
      state,
    }: {
      provider: ModelProvider;
      state: WorkflowSetupState;
      adding: boolean;
    }) => {
      const result = await syncProvider(
        provider,
        state,
        (payload) => request<WorkflowSetupState>('/api/team/workflow', payload),
        () => new Promise((resolve) => setTimeout(resolve, 2000)),
      );
      await client.invalidateQueries({ queryKey: ['model-catalog'] });
      return result.target;
    },
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ['team-workflow'] });
    },
  });
}

export function ProviderRow({
  provider,
  primary,
  catalog,
  disabled,
  refresh,
  sync,
  edit,
}: {
  provider: ModelProvider;
  primary: boolean;
  catalog: ModelCatalog;
  disabled: boolean;
  refresh: () => void;
  sync: ReturnType<typeof useProviderSync>;
  edit: () => void;
}) {
  const panel = useId(),
    [open, setOpen] = useState(false);
  const label = PROVIDER_LABELS[provider],
    choices = modelChoices(provider, catalog).filter((m) => m.selections.length);
  const error = sync.isError && sync.variables.provider === provider;
  const busy = sync.isPending && sync.variables.provider === provider;
  const refreshed = sync.isSuccess && sync.data === provider;
  return (
    <li className="provider-row">
      <div className="provider-line">
        <div className="provider-title">
          <ProviderLogo provider={provider} />
          <div>
            <h3>
              {label} {primary && <small>Team default</small>}
            </h3>
            <div className="provider-state" role="status">
              {!!choices.length && !error && <CircleCheck size={14} />}
              {error
                ? 'Refresh failed · Showing saved models'
                : choices.length
                  ? choices.length +
                    (choices.length === 1 ? ' model' : ' models') +
                    ' in Bot settings'
                  : 'No eligible models'}
            </div>
            {refreshed && (
              <small role="status">
                Models refreshed · {new Date(sync.submittedAt).toLocaleTimeString()}
              </small>
            )}
          </div>
        </div>
        <div className="provider-actions">
          <button
            className="button small"
            aria-controls={panel}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? 'Hide details' : choices.length ? 'View models' : 'Review issue'}
            <ChevronDown size={14} />
          </button>
          <button
            className="button small"
            disabled={disabled}
            onClick={refresh}
            aria-label={'Refresh ' + label + ' models'}
          >
            {busy ? (
              <LoadingLabel>Refreshing…</LoadingLabel>
            ) : (
              <>
                <RefreshCw size={14} />
                Refresh
              </>
            )}
          </button>
          <button
            className="icon-button"
            disabled={disabled}
            aria-label={'Connection settings for ' + label}
            title={'Update ' + label + ' connection'}
            onClick={edit}
          >
            <Settings2 size={16} />
          </button>
        </div>
      </div>
      {error && (
        <p role="alert" className="error">
          {sync.error.message}
        </p>
      )}
      <div className="provider-models" hidden={!open} id={panel}>
        {catalog.mode === 'legacy' && (provider === 'openrouter' || provider === 'gemini') && (
          <button className="button small" onClick={edit} disabled={disabled}>
            Add a model
          </button>
        )}
        {choices.length ? (
          <ul>
            {choices.map((m) => (
              <li key={m.model}>
                <Check size={14} />
                {m.label}
              </li>
            ))}
          </ul>
        ) : (
          <p>
            No available models. Open connection settings for {label} to check setup, then refresh
            the model list.
          </p>
        )}
      </div>
    </li>
  );
}
