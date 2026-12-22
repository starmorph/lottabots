import { ExternalLink } from 'lucide-react';
import type { ModelCatalog } from '../../shared/contracts/model-catalog';
import type { ModelProvider } from '../../shared/contracts/model-settings';
import type { WorkflowSetupState } from '../../shared/contracts/workflow-setup';
import { PROVIDER_LABELS } from './provider-logo';

// Check deployment eligibility before credentials. Provider discovery happens later
// and may return a different set of IDs from a previously saved directory.
export function needsModelSetup(provider: ModelProvider, catalog: ModelCatalog, first: boolean) {
  if (catalog.mode === 'legacy') return false;
  return !catalog.models.some(
    (entry) => entry.provider === provider && (!first || !entry.intensity),
  );
}

export function EnvironmentLink({
  state,
  web = false,
}: {
  state: WorkflowSetupState;
  web?: boolean;
}) {
  const id = web ? state.identity?.webServiceId : state.identity?.workflowId;
  const name = web ? 'web service' : state.slug;
  if (!id)
    return (
      <span>
        In Render, open <strong>{name} → Environment</strong>.
      </span>
    );
  return (
    <a
      className="button setup-destination"
      href={'https://dashboard.render.com/' + (web ? 'web/' : 'wf/') + id + '/env'}
      target="_blank"
      rel="noopener noreferrer"
    >
      Open {name} → Environment <ExternalLink size={15} aria-hidden="true" />
    </a>
  );
}

export function ProviderRequirements({
  provider,
  state,
  onClose,
}: {
  provider: ModelProvider;
  state: WorkflowSetupState;
  onClose: () => void;
}) {
  const label = PROVIDER_LABELS[provider];
  return (
    <>
      <h3>{label} needs setup on the web service</h3>
      <p>
        Before you add a key, ask the person who deployed LottaBots to verify a {label} model for
        bot tools like search and browser control.
      </p>
      <details className="setup-instructions">
        <summary>How to enable {label}</summary>
        <p>
          The web service needs a file called a model catalog. Build it from passing test results
          {provider === 'openrouter' ? ' for the exact model and upstream provider' : ''}.
        </p>
        <ol>
          <li>
            Follow the{' '}
            {state.identity?.repository ? (
              <a
                className="setup-destination"
                href={`https://github.com/${state.identity.repository}/blob/${state.commit}/docs/install.md#shared-tools-for-gemini-and-openrouter`}
                target="_blank"
                rel="noopener noreferrer"
              >
                model catalog guide <ExternalLink size={13} aria-hidden="true" />
              </a>
            ) : (
              <strong>Shared tools for Gemini and OpenRouter guide in docs/install.md</strong>
            )}
            . Include every model your team uses. This change affects all bots.
          </li>
          <li>
            On the web service, add the generated catalog under <strong>Secret Files</strong>. Set{' '}
            <code>MODEL_CATALOG_FILE</code> to its path, <code>MODEL_TOOL_PROFILE</code> to{' '}
            <code>shared-v1</code> and configure <code>BRAVE_SEARCH_API_KEY</code> for search.
            <EnvironmentLink state={state} web />
          </li>
          <li>
            Redeploy the web service and reopen this dialog. Once the model is available, add the{' '}
            {label} key on the Workflow.
            <EnvironmentLink state={state} />
          </li>
        </ol>
      </details>
      <button className="button self-start" type="button" onClick={onClose}>
        Close
      </button>
    </>
  );
}

export const keyLinks = {
  gemini: 'https://aistudio.google.com/apikey',
  openrouter: 'https://openrouter.ai/settings/keys',
  anthropic: 'https://platform.claude.com/settings/keys',
};
export function KeyInstructions({
  provider,
  state,
}: {
  provider: Exclude<ModelProvider, 'openai'>;
  state: WorkflowSetupState;
}) {
  return (
    <>
      <h3>Add the key in Render</h3>
      <p>
        Get a key from{' '}
        <a
          className="setup-destination"
          href={keyLinks[provider]}
          target="_blank"
          rel="noopener noreferrer"
        >
          {provider === 'gemini' ? 'Google AI Studio' : PROVIDER_LABELS[provider]}{' '}
          <ExternalLink size={13} aria-hidden="true" />
        </a>{' '}
        or use an existing key.
      </p>
      <EnvironmentLink state={state} />
      <p>
        Under <strong>Environment Variables</strong>, select <strong>Edit</strong>. Add{' '}
        <code>{provider.toUpperCase()}_API_KEY</code> and paste the key there.
      </p>
      {provider === 'anthropic' && (
        <p>
          Set <code>{state.canSwitch ? 'ANTHROPIC_AUTH_MODE' : 'MODEL_AUTH_MODE'}</code> to{' '}
          <code>api-key</code>. Remove any previous Anthropic federation settings.
        </p>
      )}
    </>
  );
}
