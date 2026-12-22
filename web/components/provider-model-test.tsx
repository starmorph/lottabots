import { useState } from 'react';
import { currentModelCheck, modelCheckLifetime } from '../../shared/contracts/model-directory';
import { maxModelChoices, testCandidates } from '../../shared/contracts/model-shortlist';
import type { WorkflowSetupState, ModelTestIssue } from '../../shared/contracts/workflow-setup';
import { PROVIDER_LABELS } from './provider-logo';
import './provider-model-test.css';

const issueText: Record<ModelTestIssue, string> = {
  stale:
    'This result no longer matches the current connection. Test the model again to connect it.',
  route: 'No route accepted the test request. Check your provider routing settings.',
  privacy:
    'Your provider’s data policy excludes this route. Review your account settings or choose a different model.',
  parameters: 'No route accepted the requested parameters. Tool support is still unknown.',
  access: 'The provider denied access to this model. Check your account permissions.',
  credits: 'Check your provider’s credits and spending limits before testing again.',
  rate: 'The provider is rate limiting requests. Wait before testing again.',
  service: 'The provider didn’t respond successfully. Wait before testing again.',
  tool: 'The model didn’t make the requested screenshot tool call. Try another model.',
  image:
    'The model didn’t return the expected tool call after the sample image. Try another model.',
  replay: 'The model didn’t use the previous tool result as expected. Try another model.',
  listing: 'The model couldn’t be confirmed in the latest list. Refresh from Connection settings.',
  limit: 'The test hit a token limit. Tool support is still unknown.',
  output_limit:
    'The model ran out of response tokens. You can test it again or choose another model.',
  context_limit:
    'The test input was too large for this model. Choose a model with a larger context window.',
  request: 'The provider rejected the test request. Tool support is still unknown.',
  schema: 'The provider rejected the bot’s tool definitions. Tool support is still unknown.',
  response: 'Bot Hub couldn’t read a complete response. Tool support is still unknown.',
  filtered: 'The provider filtered the test response. Tool support is still unknown.',
};

const progress = {
  computer: 'The test stopped at the first tool call.',
  coding_agent: 'The screenshot call worked. The test stopped while reading the image.',
  web_search: 'The screenshot and image checks passed. The test stopped at the final tool call.',
};

type Props = {
  result: WorkflowSetupState;
  saved: boolean;
  searchAvailable: boolean;
  onTest: (model: string, reuse: boolean) => void;
  onSettings: () => void;
};

export function ProviderModelTest({ result, saved, searchAvailable, onTest, onSettings }: Props) {
  const directory = result.directory;
  const failed = result.failedModel;
  const current = new Map(directory?.checks?.map((c) => [c.model, c]));
  const verified = new Map(
    result.reusable?.filter((c) => currentModelCheck(c)).map((c) => [c.model, c]),
  );
  const connected = (model: string) => {
    const check = current.get(model);
    return (
      !!check &&
      currentModelCheck(check) &&
      (!saved || verified.get(model)?.qualificationId === check.qualificationId)
    );
  };
  const reusable = (model: string) => verified.has(model) && !connected(model);
  const models = testCandidates(directory?.ids ?? [], result.candidateSearch).sort(
    (a, b) => Number(reusable(b)) - Number(reusable(a)),
  );
  const issue = result.modelIssue;
  const limited = issue === 'limit' || issue === 'output_limit' || issue === 'context_limit';
  const retry = limited && issue !== 'context_limit' && failed ? failed : '';
  const [query, search] = useState(models.indexOf(retry) >= maxModelChoices ? retry : '');
  const [selected, choose] = useState(
    failed
      ? retry
      : (models.slice(0, maxModelChoices).find((m) => !connected(m)) ?? models[0] ?? ''),
  );
  if (!directory) return null;
  const label = PROVIDER_LABELS[directory.provider];
  const matches = models.filter((m) => m.toLowerCase().includes(query.trim().toLowerCase()));
  const visible = matches.slice(0, maxModelChoices);
  const candidate = visible.includes(selected) ? selected : '';
  const receipt = reusable(candidate) ? verified.get(candidate) : undefined;
  const active = connected(candidate);
  return (
    <>
      <h3>
        {issue === 'stale'
          ? 'Test required'
          : limited
            ? 'Test incomplete'
            : failed
              ? 'Choose another model'
              : 'Choose a model'}
      </h3>
      <div className="provider-test-summary">
        <strong>
          {saved ? 'Your ' + label + ' key is saved.' : label + ' accepted your credentials.'}
        </strong>
        {failed ? (
          <p role="alert">
            <b>{failed}</b>
            {limited || issue === 'stale' ? <br /> : ' didn’t pass the test. '}
            {limited && result.modelStep && progress[result.modelStep] + ' '}
            {issue
              ? issueText[issue]
              : 'The check couldn’t confirm tool support. You can try again or pick another model.'}
          </p>
        ) : (
          <p>Connect a model to make it available in Bot settings.</p>
        )}
      </div>
      {models.length > maxModelChoices && (
        <input
          type="search"
          aria-label="Search models"
          placeholder={'Search ' + models.length + ' models'}
          value={query}
          onChange={(event) => search(event.currentTarget.value)}
        />
      )}
      <small aria-live="polite">
        {matches.length === 0 ? (
          'No matches. Try a different name.'
        ) : (
          <>
            Showing {visible.length}
            {matches.length > visible.length ? ' of ' + matches.length : ''}{' '}
            {matches.length === 1 ? 'model' : 'models'},{' '}
            {models.some(reusable)
              ? 'verified models first.'
              : directory.provider === 'openrouter'
                ? 'newest first. OpenRouter lists tool support for these models.'
                : 'ordered by version.'}
          </>
        )}
      </small>
      {visible.length > 0 && (
        <div className="test-model-list" role="radiogroup" aria-label="Model">
          {visible.map((model) => (
            <label key={model}>
              <input
                type="radio"
                name="test-model"
                checked={candidate === model}
                onChange={() => choose(model)}
              />
              <span>{model}</span>
              {failed === model ? (
                <small>
                  {issue === 'stale' ? 'Retest' : limited ? 'Incomplete' : 'Test failed'}
                </small>
              ) : connected(model) ? (
                <small>Connected</small>
              ) : reusable(model) ? (
                <small>Verified</small>
              ) : current.has(model) ? (
                <small>{currentModelCheck(current.get(model)!) ? 'Retest' : 'Expired'}</small>
              ) : null}
            </label>
          ))}
        </div>
      )}
      <p aria-live="polite">
        {receipt ? (
          <>
            Verified through{' '}
            {new Date(Date.parse(receipt.qualifiedAt) + modelCheckLifetime).toLocaleDateString()}.
            Connect uses the saved result without sending a model prompt.
          </>
        ) : active ? (
          verified.has(candidate) ? (
            'Already available in Bot settings. You can choose another model.'
          ) : (
            'Already in Bot settings. A new test uses up to three billable requests to verify the current connection.'
          )
        ) : (
          'Each test sends up to three billable requests with a sample image. No bot data is sent and no sandbox starts.'
        )}
      </p>
      {(!searchAvailable || directory.provider === 'openrouter') && (
        <details>
          <summary>How bots use this model</summary>
          {directory.provider === 'openrouter' && (
            <p>OpenRouter uses the tested provider route for future tasks.</p>
          )}
          {!searchAvailable && (
            <p>
              Web search is off. To enable it later, set BRAVE_SEARCH_API_KEY on the web service.
            </p>
          )}
        </details>
      )}
      <div className="workflow-buttons">
        <button type="button" className="underline" onClick={onSettings}>
          Connection settings
        </button>
        <button
          type="button"
          className="button primary"
          disabled={!candidate || (active && verified.has(candidate))}
          onClick={() => onTest(candidate, !!receipt)}
        >
          {active
            ? verified.has(candidate)
              ? 'Connected'
              : 'Retest'
            : receipt
              ? 'Connect'
              : candidate && candidate === failed
                ? 'Test again'
                : 'Test and connect'}
        </button>
      </div>
    </>
  );
}
