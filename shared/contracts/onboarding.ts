/** Progress contains observed metadata only, never another bot's conversation or files. */
export const ONBOARDING_STEP_IDS = [
  'meet-bots',
  'personal-chat',
  'attach-file',
  'save-note',
  'create-bot',
  'public-comms',
  'company-chat',
  'participants',
  'bot-collaboration',
  'controls',
  'connections',
] as const;
export type OnboardingStepId = (typeof ONBOARDING_STEP_IDS)[number];
export type OnboardingEvidence = {
  kind:
    | 'successful_reply'
    | 'attachment_reply'
    | 'saved_note'
    | 'bot_created'
    | 'bot_trial'
    | 'shared_reply'
    | 'directory_visit'
    | 'participants_added'
    | 'collaboration_result'
    | 'app_connected';
  at: number;
  botId?: string;
  taskId?: string;
  threadId?: string;
};
export type OnboardingStep = {
  id: OnboardingStepId;
  goal: 'explore' | 'complete';
  optional: boolean;
  status: 'not_started' | 'explored' | 'blocked' | 'completed';
  available: boolean;
  reason?: string;
  exploredAt?: number;
  completedAt?: number;
  evidence?: OnboardingEvidence;
};
export type OnboardingSnapshot = {
  version: 1;
  botId: string;
  startedAt: number;
  steps: OnboardingStep[];
  currentStepId: OnboardingStepId | null;
  completedCount: number;
  totalCount: number;
  companions: Array<{ templateId: string; botId: string; name: string }>;
};
export type OnboardingProgress = {
  version: 1;
  startedAt: number;
  explored: Partial<Record<OnboardingStepId, number>>;
  completed: Partial<Record<OnboardingStepId, OnboardingEvidence>>;
};
export type OnboardingCompanyFacts = {
  available: boolean;
  evidence: Partial<
    Record<'company-chat' | 'participants' | 'bot-collaboration', OnboardingEvidence>
  >;
};
export const ONBOARDING_STEPS: ReadonlyArray<{
  id: OnboardingStepId;
  goal: 'explore' | 'complete';
  optional: boolean;
}> = ONBOARDING_STEP_IDS.map((id) => ({
  id,
  goal: ['meet-bots', 'controls', 'connections'].includes(id) ? 'explore' : 'complete',
  optional: ['company-chat', 'participants', 'bot-collaboration', 'connections'].includes(id),
}));
export function isOnboardingStepId(value: unknown): value is OnboardingStepId {
  return typeof value === 'string' && ONBOARDING_STEP_IDS.some((id) => id === value);
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function bounded(value: unknown, max = 128): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
const evidenceKinds = [
  'successful_reply',
  'attachment_reply',
  'saved_note',
  'bot_created',
  'bot_trial',
  'shared_reply',
  'directory_visit',
  'participants_added',
  'collaboration_result',
  'app_connected',
] as const;
function parseEvidence(value: unknown): OnboardingEvidence {
  if (
    !object(value) ||
    !timestamp(value.at) ||
    !evidenceKinds.some((kind) => kind === value.kind) ||
    ['botId', 'taskId', 'threadId'].some((key) => value[key] !== undefined && !bounded(value[key]))
  )
    throw new Error('Invalid onboarding evidence');
  return {
    kind: value.kind as OnboardingEvidence['kind'],
    at: value.at,
    ...(bounded(value.botId) ? { botId: value.botId } : {}),
    ...(bounded(value.taskId) ? { taskId: value.taskId } : {}),
    ...(bounded(value.threadId) ? { threadId: value.threadId } : {}),
  };
}
export function parseOnboardingSnapshot(value: unknown): OnboardingSnapshot {
  if (
    !object(value) ||
    value.version !== 1 ||
    !bounded(value.botId) ||
    !timestamp(value.startedAt) ||
    !Array.isArray(value.steps) ||
    value.steps.length !== ONBOARDING_STEP_IDS.length ||
    !Array.isArray(value.companions) ||
    value.companions.length > 24 ||
    !(value.currentStepId === null || isOnboardingStepId(value.currentStepId)) ||
    !timestamp(value.completedCount) ||
    value.completedCount > 5 ||
    value.totalCount !== 5
  )
    throw new Error('Invalid onboarding progress');
  const steps: OnboardingStep[] = value.steps.map((step: unknown, index) => {
    const definition = ONBOARDING_STEPS[index];
    if (
      !object(step) ||
      !isOnboardingStepId(step.id) ||
      step.id !== definition.id ||
      step.goal !== definition.goal ||
      step.optional !== definition.optional ||
      typeof step.available !== 'boolean' ||
      !['not_started', 'explored', 'blocked', 'completed'].some(
        (status) => status === step.status,
      ) ||
      (step.reason !== undefined && !bounded(step.reason, 500)) ||
      ['exploredAt', 'completedAt'].some((key) => step[key] !== undefined && !timestamp(step[key]))
    )
      throw new Error('Invalid onboarding step');
    const evidence = step.evidence === undefined ? undefined : parseEvidence(step.evidence);
    const expected: Partial<Record<OnboardingStepId, OnboardingEvidence['kind'][]>> = {
      'personal-chat': ['successful_reply'],
      'attach-file': ['attachment_reply'],
      'save-note': ['saved_note'],
      'create-bot': ['bot_created', 'bot_trial'],
      'public-comms': ['successful_reply'],
      'company-chat': ['shared_reply', 'directory_visit'],
      participants: ['participants_added'],
      'bot-collaboration': ['collaboration_result'],
      // Skipping only explores this step; a connected app or linked Slack completes it.
      connections: ['app_connected'],
    };
    if (evidence && !expected[step.id]?.includes(evidence.kind))
      throw new Error('Invalid onboarding evidence kind');
    if (
      step.status === 'completed' &&
      (!timestamp(step.completedAt) || !evidence || evidence.kind === 'bot_created')
    )
      throw new Error('Invalid onboarding completion');
    if (step.status !== 'completed' && step.completedAt !== undefined)
      throw new Error('Invalid onboarding completion time');
    return {
      id: step.id,
      goal: definition.goal,
      optional: definition.optional,
      status: step.status as OnboardingStep['status'],
      available: step.available,
      ...(typeof step.reason === 'string' ? { reason: step.reason } : {}),
      ...(typeof step.exploredAt === 'number' ? { exploredAt: step.exploredAt } : {}),
      ...(typeof step.completedAt === 'number' ? { completedAt: step.completedAt } : {}),
      ...(evidence ? { evidence } : {}),
    };
  });
  if (
    steps.filter(
      (step) => step.goal === 'complete' && !step.optional && step.status === 'completed',
    ).length !== value.completedCount
  )
    throw new Error('Invalid onboarding count');
  const companions = value.companions.map((item: unknown) => {
    if (
      !object(item) ||
      !bounded(item.templateId) ||
      !bounded(item.botId) ||
      !bounded(item.name, 80)
    )
      throw new Error('Invalid onboarding companion');
    return { templateId: item.templateId, botId: item.botId, name: item.name };
  });
  return {
    version: 1,
    botId: value.botId,
    startedAt: value.startedAt,
    steps,
    currentStepId: value.currentStepId,
    completedCount: value.completedCount,
    totalCount: 5,
    companions,
  };
}
