import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Info } from 'lucide-react';
import type { WorkflowSetupState } from '../../shared/contracts/workflow-setup';
import type { ModelCatalog } from '../../shared/contracts/model-catalog';
import { modelChoices } from '../../shared/contracts/model-choices';
import { MODEL_PROVIDERS } from '../../shared/contracts/model-settings';
import { usePrivateApi } from './private-session';
import { ProviderLogo, PROVIDER_LABELS } from './provider-logo';
import { SelectField } from './select-field';
import { LoadingLabel } from './loading';

export function TeamModel({
  state,
  catalog,
  first,
  onDone,
  onCancel,
}: {
  state: WorkflowSetupState;
  catalog: ModelCatalog;
  first: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const api = usePrivateApi(),
    client = useQueryClient();
  const [selected, choose] = useState(''),
    [busy, setBusy] = useState(false),
    [error, fail] = useState('');
  const directory =
    first && state.directory?.provider === state.provider ? state.directory : undefined;
  const options = MODEL_PROVIDERS.flatMap((provider) => {
    if (first && provider !== state.provider) return [];
    const saved =
      directory ??
      catalog.directories?.[provider] ??
      (catalog.directory?.provider === provider ? catalog.directory : undefined);
    if (!saved) return [];
    return modelChoices(provider, {
      ...catalog,
      directories: { ...catalog.directories, [provider]: saved },
    })
      .filter((m) => m.selections.some((s) => !s.intensity))
      .map((m) => ({
        value: provider + '/' + m.model,
        provider,
        model: m.model,
        label: m.label,
        description: PROVIDER_LABELS[provider],
        icon: <ProviderLogo provider={provider} />,
      }));
  });
  const current = state.provider + '/' + state.defaultModel;
  const choice =
    options.find((o) => o.value === (selected || current)) ?? (first ? options[0] : undefined);
  async function save() {
    if (busy || (!choice && state.canSwitch)) return;
    setBusy(true);
    fail('');
    try {
      if (first)
        await api('/api/team/tasks', {
          enabled: true,
          confirmed: true,
          ...(state.canSwitch && { revision: state.revision, model: choice?.model }),
        });
      else
        await api('/api/team/workflow', {
          action: 'change-default',
          provider: choice?.provider,
          model: choice?.model,
          revision: state.revision,
          previousModel: state.defaultModel,
        });
      await Promise.all(
        ['team-invitations', 'workspace', 'model-catalog', 'model-settings', 'team-workflow'].map(
          (k) => client.invalidateQueries({ queryKey: [k] }),
        ),
      );
      onDone();
    } catch (e) {
      fail(e instanceof Error ? e.message : 'Refresh Team settings to check the saved model.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="team-model">
      {first && (
        <>
          <small>Team setup · 2 of 2</small>
          <h2>Choose your team’s default model</h2>
        </>
      )}
      <p>Bots use this model unless someone chooses another for their hub or bot.</p>
      {state.canSwitch &&
        (options.length ? (
          <SelectField
            label="Team default"
            disabled={busy}
            value={choice?.value ?? ''}
            options={options}
            onChange={choose}
          />
        ) : (
          <p role="alert">
            No available default model. Check that the provider account can list models or choose
            another provider.
          </p>
        ))}
      {first && (
        <div className="update-note">
          <Info size={16} />
          Finishing setup lets everyone on your team run bots. Each run can incur model, Workflow
          and sandbox charges.
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="workflow-buttons">
        <button className="button" disabled={busy} onClick={onCancel}>
          {first ? 'Do this later' : 'Cancel'}
        </button>
        {(first || (choice && choice.value !== current)) && (
          <button
            className="button primary"
            disabled={busy || (!choice && state.canSwitch)}
            onClick={() => void save()}
          >
            {busy ? (
              <LoadingLabel>Saving…</LoadingLabel>
            ) : first ? (
              <>
                Finish setup <ArrowRight size={16} />
              </>
            ) : (
              'Save team default'
            )}
          </button>
        )}
      </div>
    </div>
  );
}
