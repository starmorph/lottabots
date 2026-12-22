import { useState } from 'react';
import {
  environmentFrom,
  rememberEnvironment,
  savedEnvironment,
} from '../lib/workflow-environment';
import { Check, Copy, ExternalLink, Info } from 'lucide-react';
import type { WorkflowSetupState } from '../../shared/contracts/workflow-setup';
import {
  providerIdPattern,
  validProviderId,
  workflowFields,
} from '../../shared/contracts/workflow-setup';

function CopyClaim({ label, value }: { label: string; value: string }) {
  const [message, setMessage] = useState('');
  return (
    <div className="trust-claim">
      <strong>{label}</strong>
      <code>{value}</code>
      <button
        className="button"
        type="button"
        aria-label={'Copy ' + label}
        title={'Copy ' + label}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setMessage('Copied');
          } catch {
            setMessage('Select and copy the value manually.');
          }
        }}
      >
        {message === 'Copied' ? <Check size={15} /> : <Copy size={15} />}
      </button>
      {message && <small role="status">{message}</small>}
    </div>
  );
}

export function ProviderTrust({
  provider,
  state,
  draft,
}: {
  draft?: Record<string, string>;
  provider: 'openai' | 'anthropic';
  state: WorkflowSetupState;
}) {
  const [step, setStep] = useState(draft ? 2 : 1);
  const identity = state.identity;
  const openai = provider === 'openai';
  const storageKey = 'workflow-environment:' + identity?.workspaceId + ':' + identity?.workflowId;
  const [manual, setManual] = useState(() => (identity ? savedEnvironment(storageKey) : undefined));
  const environment = manual ?? identity?.suggestedEnvironmentId ?? '';
  const envId = identity?.environmentId ?? environmentFrom(environment);
  function changeEnvironment(value: string) {
    setManual(value);
    rememberEnvironment(storageKey, value);
  }
  const subject =
    state.subject ??
    (identity && envId
      ? 'workspace:' +
        identity.workspaceId +
        ':environment:' +
        envId +
        ':service:' +
        identity.workflowId
      : undefined);
  const consoleUrl = openai
    ? 'https://platform.openai.com/settings/organization/security/workload-identity-provider'
    : 'https://platform.claude.com/settings/workload-identity-federation';
  return (
    <>
      <div className="trust-guide">
        <h4>1. Allow this Workflow in {openai ? 'OpenAI' : 'Anthropic'}</h4>
        {step === 1 ? (
          <>
            {identity ? (
              <>
                <div className="subject-panel">
                  {subject ? (
                    <>
                      <CopyClaim key={subject} label="Subject" value={subject} />
                      <p>
                        {openai ? (
                          <>
                            In the service account mapping, match the <code>sub</code> claim to this
                            entire value.
                          </>
                        ) : (
                          <>
                            Paste this value into <strong>Subject pattern</strong> in the federation
                            rule. It gives access only to this Workflow.
                          </>
                        )}
                      </p>
                    </>
                  ) : null}
                  {!identity.environmentId &&
                    !state.subject &&
                    (subject ? (
                      <p>
                        {manual
                          ? 'Using the environment you selected.'
                          : 'Using the web app’s environment. Check that the Workflow is there too.'}{' '}
                        <button
                          type="button"
                          className="underline"
                          onClick={() => changeEnvironment('')}
                        >
                          Change environment
                        </button>
                      </p>
                    ) : (
                      <>
                        <strong>Copy the environment link from Render</strong>
                        <p>
                          Open{' '}
                          <a
                            href={'https://dashboard.render.com/wf/' + identity.workflowId}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {state.slug} in Render
                          </a>
                          . Click <strong>← Environment</strong> above the Workflow name in the left
                          sidebar. Copy the full URL from your browser’s address bar.
                        </p>
                        <label className="field">
                          Environment link
                          <input
                            type="text"
                            value={environment}
                            autoComplete="off"
                            spellCheck={false}
                            placeholder="Paste the environment link"
                            onChange={(event) => changeEnvironment(event.target.value)}
                          />
                        </label>
                        {environment ? (
                          <small role="alert">
                            This link doesn’t identify an environment. Open the Workflow and click
                            <strong> ← Environment</strong> before copying the URL.
                          </small>
                        ) : (
                          <small>
                            Look for the back arrow. The Environment option under Manage opens
                            variables.
                          </small>
                        )}
                        <small>
                          For automatic detection, grant <strong>Services → Read</strong> on the{' '}
                          <a
                            href="https://dashboard.render.com/u/settings#api-keys"
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            existing Render key
                          </a>{' '}
                          and reload this page.
                        </small>
                        <details>
                          <summary>Workflow outside a project?</summary>
                          <button
                            type="button"
                            className="underline"
                            onClick={() => changeEnvironment('default')}
                          >
                            Use the default environment
                          </button>
                        </details>
                      </>
                    ))}
                </div>
                <CopyClaim
                  label="Issuer URL"
                  value={'https://oidc.render.com/' + identity.workspaceId}
                />
                <CopyClaim
                  label="Audience"
                  value={openai ? 'api.openai.com' : 'api.anthropic.com'}
                />
              </>
            ) : (
              <a href="https://render.com/docs/oidc" target="_blank" rel="noopener noreferrer">
                Find your Workflow subject and issuer in Render
              </a>
            )}
            <p>
              {openai ? (
                <>
                  In OpenAI Security, create a workload identity provider with the issuer and
                  audience above. Add a mapping for your project service account using the subject.
                </>
              ) : (
                <>
                  Ask an Anthropic admin to create a{' '}
                  <a
                    href="https://platform.claude.com/settings/service-accounts"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Developer service account
                  </a>
                  , add the issuer and create a federation rule. You can also use an API key in
                  Render below.
                </>
              )}
            </p>
            <a
              className="trust-console"
              href={consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open {openai ? 'OpenAI security settings' : 'Claude Console'}{' '}
              <ExternalLink size={14} />
            </a>
            <small>
              Requires Render Pro or higher and access to{' '}
              {openai ? 'OpenAI organization security' : 'Anthropic admin'} settings.
            </small>
            <button className="button" type="button" onClick={() => setStep(2)}>
              Find the IDs
            </button>
          </>
        ) : (
          <button type="button" className="underline" onClick={() => setStep(1)}>
            Show trust settings
          </button>
        )}
      </div>
      {step === 2 && (
        <div className="trust-guide">
          <h4>2. Enter the IDs from {openai ? 'OpenAI' : 'Anthropic'}</h4>
          <p>
            {!openai &&
              'Find the rule under Rules and the other IDs in your Claude Console settings. '}
            Only enter IDs here. Keep API keys in Render.
          </p>
          {Object.entries(workflowFields[provider] ?? {}).map(([name, label]) => (
            <div key={name} className="field">
              <label htmlFor={name}>{label}</label>
              {name === 'OPENAI_IDENTITY_PROVIDER_ID' && (
                <small id={name + '-help'}>
                  Open{' '}
                  <a href={consoleUrl} target="_blank" rel="noopener noreferrer">
                    Workload Identity Providers
                  </a>{' '}
                  and copy <strong>Provider ID</strong> from your provider’s row.
                </small>
              )}
              {name === 'OPENAI_SERVICE_ACCOUNT_ID' && (
                <small id={name + '-help'}>
                  Click the provider name, then the name of your mapping. Click the{' '}
                  <Info className="inline-block align-text-bottom" size={15} aria-hidden="true" />{' '}
                  info icon beside <strong>Service account</strong> and copy the{' '}
                  <strong>User ID</strong>. You can also select the service account in{' '}
                  <a
                    href="https://platform.openai.com/settings/organization/people/members"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    People
                  </a>
                  .
                </small>
              )}
              <input
                id={name}
                aria-describedby={openai ? name + '-help' : undefined}
                name={name}
                defaultValue={draft?.[name]}
                type="text"
                required
                autoComplete="off"
                spellCheck={false}
                maxLength={160}
                pattern={providerIdPattern.replace('_-', '_\\-')}
                onChange={(event) => {
                  const el = event.currentTarget;
                  el.setCustomValidity(
                    !el.value || validProviderId(el.value)
                      ? ''
                      : 'Enter a provider ID. Never paste an API key here.',
                  );
                }}
              />
            </div>
          ))}
          <button className="button primary">Review changes</button>
        </div>
      )}
    </>
  );
}
