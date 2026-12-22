import type { ModelProvider } from './model-settings.ts';

export const workflowFields: Partial<Record<ModelProvider, Record<string, string>>> = {
  openai: {
    OPENAI_IDENTITY_PROVIDER_ID: 'Identity provider ID',
    OPENAI_SERVICE_ACCOUNT_ID: 'Service account user ID',
  },
  anthropic: {
    ANTHROPIC_FEDERATION_RULE_ID: 'Federation rule ID',
    ANTHROPIC_ORGANIZATION_ID: 'Organization ID',
    ANTHROPIC_SERVICE_ACCOUNT_ID: 'Service account ID',
    ANTHROPIC_WORKSPACE_ID: 'Anthropic workspace ID',
  },
};
export const providerIdPattern = '^[a-zA-Z0-9][a-zA-Z0-9_-]{1,159}$';
export function validProviderId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    new RegExp(providerIdPattern).test(value) &&
    !/^(sk-|sk_|rnd-|rbk_|AIza|Bearer|eyJ)/i.test(value)
  );
}
export const modelTestFailures = [
  'stale',
  'route',
  'privacy',
  'parameters',
  'access',
  'credits',
  'rate',
  'service',
  'tool',
  'image',
  'replay',
  'listing',
  'limit', // Older Workflows merged the two limits.
  'output_limit',
  'context_limit',
  'request',
  'schema',
  'response',
  'filtered',
] as const;
export type ModelTestIssue = (typeof modelTestFailures)[number];
export function isModelTestIssue(value: unknown): value is ModelTestIssue {
  return modelTestFailures.some((issue) => issue === value);
}

export type ConnectionStatus =
  | 'checking'
  | 'verified'
  | 'incompatible'
  | 'missing'
  | 'rejected'
  | 'unavailable'
  | 'uncertain';
export type WorkflowIdentity = {
  workflowId: string;
  webServiceId?: string;
  repository?: string;
  workspaceId: string;
  environmentId?: string;
  suggestedEnvironmentId?: string;
};
export type WorkflowSetupState = {
  provider: ModelProvider;
  target?: ModelProvider;
  canSwitch: boolean;
  commit: string;
  slug: string;
  defaultModel?: string;
  maintenance?: 'updating' | 'restoring' | 'complete' | 'failed';
  revision: string;
  status: 'idle' | 'saving' | 'building' | 'registering' | 'ready' | 'failed' | 'uncertain';
  identity?: WorkflowIdentity;
  connection?: ConnectionStatus;
  candidateSearch?: true;
  reusable?: import('./model-directory.ts').ModelCheck[];
  failedModel?: string;
  modelIssue?: ModelTestIssue;
  modelStep?: 'computer' | 'coding_agent' | 'web_search';
  providerVault?: 2;
  directory?: import('./model-directory.ts').ModelDirectory;
  subject?: string;
};
