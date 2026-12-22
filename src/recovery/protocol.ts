import type {
  AgentState,
  ActionResult,
  ToolResult,
  Checkpoint,
} from '../../shared/contracts/model.ts';
import type { Skill } from '../skills/catalog.ts';
import type { ResultReservation } from '../../shared/contracts/result-outbox.ts';
import type { AgentBootstrap } from '../../shared/contracts/agent-bootstrap.ts';
export type WorkspaceFile = { path: string; base64: string };
export type SkillPayload = {
  resultReservation?: ResultReservation;
  modelConfiguration?: import('../../shared/contracts/entities.ts').ModelConfiguration;
  git?: import('../../shared/contracts/github.ts').GitBridgeConfig;
  sandboxId: string;
  operation: { name: string; args: Record<string, unknown> };
  skills: Skill[];
  attachments: { id: string; name: string; base64: string }[];
  files?: WorkspaceFile[];
};
export type ExecutionResult = { done?: boolean; blocked?: boolean; text?: string };
export type RecoveryResponse = {
  deliveryVersion?: number;
  journalStorageVersion?: number;
  skillStartVersion?: number;
  journalWorkspaceId?: string;
  reserved?: boolean;
  revision?: number;
  checkpoint?: Checkpoint | null;
  completed?: boolean;
  result?: unknown;
};
export type WorkerResponses = {
  claim: { settled?: ExecutionResult; agentBootstrap?: AgentBootstrap };
  context: AgentState;
  action: ActionResult;
  event: unknown;
  tool: ToolResult;
  computer: unknown;
  workspace: unknown;
  'agent-workspace': unknown;
  'skill-start': {
    completed?: boolean;
    result?: ToolResult;
    acknowledgementVersion?: number;
    resultStorageVersion?: number;
  };
  'skill-input': SkillPayload;
  'skill-start-v2': WorkerResponses['skill-start'];
  'skill-finish': ToolResult;
  'skill-result-v1': ToolResult;
  'skill-result-v2': {
    stored: true;
    resultId: string;
    digest: string;
    applied: boolean;
    result?: ToolResult;
  };
  'coding-authorize': { authorized: boolean };
  finish: unknown;
  recovery: RecoveryResponse;
  'recovery-v2': RecoveryResponse;
  'recovery-v3': RecoveryResponse;
  'usage-v2': unknown;
};
/** Trusted relay replies are selected by operation; payloads stay private to the fenced worker. */
export type WorkerCall = <K extends keyof WorkerResponses>(
  operation: K,
  input?: Record<string, unknown>,
) => Promise<WorkerResponses[K]>;
export type RecoveryReceipt = {
  deliveryId?: string;
  deliveryVersion?: 2;
  resultHash?: string;
  delivery?: { version: 2; revision: number; hash: string; attemptId: string; executionId: string };
  value?: Checkpoint;
  hash?: string;
  status?: string;
  attemptId?: string;
  executionId?: string;
  startedAt?: number;
  completedAt?: number;
  result?: unknown;
};
