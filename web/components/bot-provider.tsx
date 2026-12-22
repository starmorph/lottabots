import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus } from 'lucide-react';
import { useInvitations } from './team-invitations';
import { useWorkflowStatus, ProviderDialog } from './workflow-setup';
import { useModelCatalog } from './model-settings';
import { MODEL_PROVIDERS, type ModelSelection } from '../../shared/contracts/model-settings';
import { modelChoices } from '../../shared/contracts/model-choices';
import { PROVIDER_LABELS } from './provider-logo';
import { useQueryClient } from '@tanstack/react-query';
import type { ModelCatalog } from '../../shared/contracts/model-catalog';
export function BotProvider({ onSelect }: { onSelect: (choice: ModelSelection) => void }) {
  const team = useInvitations().data,
    client = useQueryClient();
  const [open, setOpen] = useState(false),
    [message, notify] = useState('');
  const owner = team?.owner && team.canManageTasks && !team.local;
  const query = useWorkflowStatus(!!owner && open);
  const catalog = useModelCatalog(!!owner);
  if (!owner || !catalog.data || (!open && !team.enabled)) return null;
  const available = MODEL_PROVIDERS.filter(
    (p) => p !== team.provider && !catalog.data?.directories?.[p],
  );
  return (
    <>
      {message && <p role="status">{message}</p>}
      {available.length > 0 && (
        <button
          type="button"
          className="button small self-start"
          onClick={() => setOpen(true)}
          disabled={open}
        >
          <Plus size={14} />
          Connect another provider
        </button>
      )}
      {open &&
        (query.isPending ? (
          <p role="status">Checking provider settings…</p>
        ) : !query.data?.canSwitch ? (
          <p role="alert">
            Provider setup is unavailable. Check Team settings.{' '}
            <button className="underline" type="button" onClick={() => setOpen(false)}>
              Dismiss
            </button>
          </p>
        ) : (
          createPortal(
            <ProviderDialog
              catalog={catalog.data}
              state={query.data}
              enabled
              available={available}
              onClose={() => setOpen(false)}
              onDone={(id) => {
                setOpen(false);
                const latest = client.getQueryData<ModelCatalog>(['model-catalog']);
                const choice =
                  latest &&
                  modelChoices(id, latest).find((m) => m.selections.length)?.selections[0];
                if (choice) onSelect(choice);
                notify(
                  PROVIDER_LABELS[id] +
                    (choice
                      ? ' connected. Review the model and save this bot. Your team default is unchanged.'
                      : ' connected, but no compatible models are available.'),
                );
              }}
            />,
            document.body,
          )
        ))}
    </>
  );
}
