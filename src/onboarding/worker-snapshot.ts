import type { OnboardingSnapshot } from '../../shared/contracts/onboarding.ts';

/** Workflow releases overlap web releases. Older workers understand exploration,
 * but reject the newer directory_visit and app_connected evidence kinds (and a completed
 * exploration step). Keep that boundary compatible while preserving the server-selected
 * next step and the observed time. */
export function onboardingWorkerSnapshot(snapshot: OnboardingSnapshot): OnboardingSnapshot {
  return {
    ...snapshot,
    steps: snapshot.steps.map((step) => {
      if (step.evidence?.kind !== 'directory_visit' && step.evidence?.kind !== 'app_connected')
        return step;
      const { completedAt: _completedAt, evidence, ...rest } = step;
      return { ...rest, status: 'explored', exploredAt: evidence.at };
    }),
  };
}
