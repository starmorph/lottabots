import './onboarding.css';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, Circle, Minus, X } from 'lucide-react';
import { parseOnboardingSnapshot } from '../../../shared/contracts/onboarding.ts';
import type { OnboardingStepId } from '../../../shared/contracts/onboarding.ts';
import { usePrivateSession } from '../../components/private-session';
import { LoadingLabel } from '../../components/loading';
import { ONBOARDING_LABELS, onboardingAction } from './actions';
import type { OnboardingAction } from './actions';
import { OnboardingApps } from './OnboardingApps';
import type { SlackSignInFailure } from '../../../shared/contracts/slack.ts';
import './onboarding.css';

export function OnboardingPanel({
  botId,
  onAction,
  currentBotId,
  currentDraft = '',
  currentAttachmentNames = [],
  busyBotIds = [],
  preparingDisabled = false,
  minimized = false,
  onMinimize,
  onDismiss,
  slackFailure = null,
}: {
  botId: string;
  onAction: (action: OnboardingAction) => Promise<boolean>;
  currentBotId?: string;
  currentDraft?: string;
  currentAttachmentNames?: string[];
  busyBotIds?: string[];
  preparingDisabled?: boolean;
  minimized?: boolean;
  onMinimize?: () => void;
  onDismiss?: () => void;
  /** A Slack sign-in started from this guide that came back refused. */
  slackFailure?: SlackSignInFailure | null;
}) {
  const { scope } = usePrivateSession(),
    client = useQueryClient();
  const [selected, setSelected] = useState<OnboardingStepId | null>(null),
    [acting, setActing] = useState(false),
    [stepsOpen, setStepsOpen] = useState(false),
    [actionError, setActionError] = useState('');
  const key = ['onboarding', botId];
  const query = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) =>
      parseOnboardingSnapshot(
        await scope.json<unknown>(
          `/api/bots/${encodeURIComponent(botId)}/onboarding`,
          undefined,
          signal,
        ),
      ),
    refetchInterval: 2500,
    retry: false,
  });
  const explored = useMutation({
    mutationFn: async (stepId: OnboardingStepId) =>
      parseOnboardingSnapshot(
        await scope.json<unknown>(`/api/bots/${encodeURIComponent(botId)}/onboarding/explored`, {
          stepId,
        }),
      ),
    onSuccess: (snapshot) => {
      scope.assertActive();
      client.setQueryData(key, snapshot);
    },
    retry: false,
  });
  const controls = (
    <div className="onboarding-panel-controls">
      {onMinimize && (
        <button
          type="button"
          className="icon-button"
          aria-label={minimized ? 'Expand Getting started' : 'Minimize Getting started'}
          title={minimized ? 'Expand Getting started' : 'Minimize Getting started'}
          aria-expanded={!minimized}
          onClick={onMinimize}
        >
          {minimized ? <ChevronRight size={15} /> : <Minus size={15} />}
        </button>
      )}
      {onDismiss && (
        <button
          type="button"
          className="icon-button"
          aria-label="Dismiss Getting started"
          title="Dismiss guide · reopen in Onboarding"
          onClick={onDismiss}
        >
          <X size={15} />
        </button>
      )}
    </div>
  );
  if (query.isPending)
    return (
      <div className="onboarding-panel onboarding-unavailable" role="status">
        <LoadingLabel>Loading your guide…</LoadingLabel>
        {controls}
      </div>
    );
  if (query.error || !query.data)
    return (
      <div className="onboarding-panel onboarding-unavailable">
        <span>Getting started is temporarily unavailable.</span>
        <button type="button" className="button small" onClick={() => void query.refetch()}>
          Try again
        </button>
        {controls}
      </div>
    );
  const snapshot = query.data,
    step = snapshot.steps.find((item) => item.id === (selected ?? snapshot.currentStepId));
  const action = step ? onboardingAction(snapshot, step) : null;
  const label = step ? ONBOARDING_LABELS[step.id] : null;
  const createdTarget =
    step?.id === 'create-bot' &&
    action?.kind === 'bot' &&
    action.botId !== snapshot.companions.find((item) => item.templateId === 'bot-builder')?.botId;
  const targetName = snapshot.companions.find((item) => item.botId === action?.botId)?.name;
  const preparesMessage = action?.kind === 'bot' || action?.kind === 'sample-file';
  const targetBusy = preparesMessage && !!action.botId && busyBotIds.includes(action.botId);
  const messagePrepared =
    preparesMessage &&
    action.botId === currentBotId &&
    !!action.prompt &&
    currentDraft.trim().includes(action.prompt.trim()) &&
    (action.kind !== 'sample-file' || currentAttachmentNames.includes(action.file.name));
  const basics = snapshot.steps.filter((item) => !item.optional && item.goal === 'complete');
  const stepNumber = basics.findIndex((item) => item.id === step?.id) + 1;
  async function openAction(chosen = action) {
    if (!step || !chosen || acting || targetBusy || preparingDisabled) return;
    setActing(true);
    setActionError('');
    try {
      if (await onAction(chosen)) {
        await explored.mutateAsync(step.id);
        setSelected(null);
      }
    } catch {
      setActionError(
        'Could not open this step or save its visit. Your completed activities are still tracked.',
      );
    } finally {
      setActing(false);
    }
  }
  return (
    <section
      className={`onboarding-panel${minimized ? ' onboarding-minimized' : ''}`}
      aria-label="Getting started"
    >
      <header>
        <div className="onboarding-title">
          <strong>Getting started</strong>
          <span aria-live="polite">
            {snapshot.completedCount} of {snapshot.totalCount}
            <span className="sr-only"> basics completed</span>
          </span>
          <span
            className="onboarding-progress"
            role="progressbar"
            aria-label="Completed onboarding basics"
            aria-valuenow={snapshot.completedCount}
            aria-valuemin={0}
            aria-valuemax={snapshot.totalCount}
          >
            {basics.map((item) => (
              <i
                key={item.id}
                className={item.status === 'completed' ? 'is-complete' : undefined}
              />
            ))}
          </span>
          {!minimized && (
            <button
              type="button"
              className="onboarding-view-steps"
              aria-expanded={stepsOpen}
              aria-controls={`onboarding-steps-${botId}`}
              onClick={() => setStepsOpen((value) => !value)}
            >
              View steps <ChevronRight size={12} />
            </button>
          )}
        </div>
        {controls}
      </header>
      {!minimized && (
        <>
          {step && label ? (
            <div className="onboarding-current">
              <span className="onboarding-step-number" aria-hidden="true">
                {step.status === 'completed' ? <Check size={16} /> : stepNumber || '→'}
              </span>
              <div className="onboarding-current-copy">
                <h3>
                  {createdTarget ? 'Try your new bot' : label.title}
                  {step.optional && <span className="onboarding-optional">Optional</span>}
                </h3>
                <p>
                  {targetBusy
                    ? `${targetName || 'Your bot'} is working. Wait for its reply.`
                    : createdTarget
                      ? 'Your bot is ready to try. Send the sample changes and read its reply to finish this step.'
                      : step.reason || label.description}
                </p>
              </div>
              {step.id === 'connections' &&
                step.status !== 'completed' &&
                step.status !== 'explored' && (
                  <button
                    type="button"
                    className="button small onboarding-skip"
                    disabled={acting || explored.isPending}
                    onClick={() =>
                      void explored
                        .mutateAsync(step.id)
                        .then(() => setSelected(null))
                        .catch(() => {})
                    }
                  >
                    Skip for now
                  </button>
                )}
              {action && !messagePrepared && (
                <button
                  type="button"
                  className={`button small onboarding-action${step.id === 'connections' ? ' onboarding-action-quiet' : ''}`}
                  disabled={acting || explored.isPending || targetBusy || preparingDisabled}
                  onClick={() => void openAction()}
                >
                  {targetBusy ? (
                    <span role="status">Waiting for reply…</span>
                  ) : acting ? (
                    <LoadingLabel>Opening…</LoadingLabel>
                  ) : (
                    <>
                      {preparesMessage && action.botId === currentBotId
                        ? action.kind === 'sample-file'
                          ? 'Attach sample file'
                          : 'Prepare message'
                        : createdTarget
                          ? 'Open your new bot'
                          : preparesMessage && targetName
                            ? `Open ${targetName}`
                            : label.button}
                      <ChevronRight size={14} />
                    </>
                  )}
                </button>
              )}
            </div>
          ) : (
            <p className="onboarding-finished">
              You’ve finished the available steps. You can revisit a step below.
            </p>
          )}
          {step?.id === 'connections' && action && (
            <OnboardingApps
              disabled={acting || explored.isPending}
              slackFailure={slackFailure}
              onSetup={(setupTarget) => void openAction({ ...action, kind: 'connections', setupTarget })}
            />
          )}
          {stepsOpen && (
            <div className="onboarding-steps" id={`onboarding-steps-${botId}`}>
              {action?.prompt && !messagePrepared && (
                <details className="onboarding-suggested">
                  <summary>Suggested message</summary>
                  <p>{action.prompt}</p>
                </details>
              )}
              <ol>
                {snapshot.steps.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      aria-current={step?.id === item.id ? 'step' : undefined}
                      onClick={() => {
                        setSelected(item.id);
                        setStepsOpen(false);
                      }}
                    >
                      {item.status === 'completed' ? <Check size={14} /> : <Circle size={12} />}
                      <span>{ONBOARDING_LABELS[item.id].title}</span>
                      <small>
                        {!item.available
                          ? 'Unavailable'
                          : item.status === 'blocked'
                            ? 'Needs attention'
                            : item.status === 'completed'
                              ? 'Done'
                              : item.status === 'explored'
                                ? 'Explored'
                                : item.optional
                                  ? 'Optional'
                                  : item.goal === 'explore'
                                    ? 'Explore'
                                    : 'Try it'}
                      </small>
                    </button>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      )}
      {(actionError || explored.error) && (
        <p role="status" className="onboarding-error">
          {actionError || 'Could not save this visit. Your completed activities are still tracked.'}
        </p>
      )}
    </section>
  );
}
