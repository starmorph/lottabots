export type SkillOperationRecord = {
  taskId: string;
  callId: string;
  hash: string;
  reviewPolicyVersion?: number;
  name: string;
  args: {
    source?: string;
    skills?: string[];
    skill?: string;
    command?: string;
    agent?: 'codex' | 'claude_code' | 'builtin';
    prompt?: string;
    directory?: string;
  };
  status: string;
  attemptId?: string;
  executionId?: string;
  sessionId?: string;
  resultId?: string;
  gitGrants?: import('./github.ts').GitGrantSnapshot[];
  result?: unknown;
  resultAcknowledgement?: { version: 1; digest: string };
  failure?: { stage: string; exitCode?: number; httpStatus?: number };
};
