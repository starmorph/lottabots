import { isRecord } from './validation.ts';

export const ACTION_CATEGORIES = [
  'commands',
  'computer',
  'connectors',
  'bot_setup',
  'files',
  'automation',
  'library',
] as const;
export type ActionCategory = (typeof ACTION_CATEGORIES)[number];
export type ReviewDecision = 'allow' | 'ask' | 'deny';
export type ActionRule = {
  category: ActionCategory;
  decision: ReviewDecision;
  tool?: string;
  connectionId?: string;
};
export type ActionPolicy = {
  version: number;
  defaultDecision: ReviewDecision;
  rules: ActionRule[];
};
export type ActionRequest = {
  id: string;
  botId: string;
  taskId: string;
  attemptId: string;
  executionId: string;
  epoch: number;
  callId: string;
  category: ActionCategory;
  tool: string;
  args: Record<string, unknown>;
  digest: string;
  policyVersion: number;
  toolPolicyRevision: number;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'approved' | 'denied' | 'consumed';
  consumedBy?: { taskId: string; callId: string; attemptId: string; executionId: string };
};

export function normalizeActionPolicy(value: unknown): ActionPolicy {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !['version', 'defaultDecision', 'rules'].includes(key)) ||
    !Number.isSafeInteger(value.version) ||
    typeof value.version !== 'number' ||
    value.version < 0
  )
    throw new Error('Read the current action policy before editing');
  const decision = (input: unknown): ReviewDecision => {
    if (input !== 'allow' && input !== 'ask' && input !== 'deny')
      throw new Error('Invalid review decision');
    return input;
  };
  if (!Array.isArray(value.rules) || value.rules.length > 40)
    throw new Error('Select up to 40 action rules');
  const rules = value.rules.map((raw: unknown): ActionRule => {
    if (
      !isRecord(raw) ||
      Object.keys(raw).some(
        (key) => !['category', 'decision', 'tool', 'connectionId'].includes(key),
      )
    )
      throw new Error('Invalid action rule');
    const category = ACTION_CATEGORIES.find((item) => item === raw.category);
    if (!category) throw new Error('Invalid action category');
    const optional = (input: unknown) => {
      if (input === undefined) return undefined;
      if (typeof input !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(input))
        throw new Error('Invalid exact action selector');
      return input;
    };
    const tool = optional(raw.tool),
      connectionId = optional(raw.connectionId);
    if (connectionId && category !== 'connectors')
      throw new Error('Connection selectors require connector rules');
    return {
      category,
      decision: decision(raw.decision),
      ...(tool ? { tool } : {}),
      ...(connectionId ? { connectionId } : {}),
    };
  });
  return { version: value.version, defaultDecision: decision(value.defaultDecision), rules };
}
