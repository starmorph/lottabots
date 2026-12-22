import type { RecoveryDecision } from './recovery.ts';
import type { ArtifactRecord, BotRecord, ChatRecord, EventRecord, TaskRecord } from './entities.ts';
export type Artifact = ArtifactRecord & { text?: string };
export type { ReplySnapshot } from './message.ts';
export type Task = Pick<
  TaskRecord,
  | 'id'
  | 'prompt'
  | 'replyTo'
  | 'status'
  | 'createdAt'
  | 'artifactIds'
  | 'parentId'
  | 'finishedAt'
  | 'startedAt'
  | 'partialReply'
  | 'modelConfiguration'
  | 'sendNowAt'
> & {
  recovery?: {
    version: number;
    status: string;
    revision: number;
    turn?: number;
    resumeCount?: number;
    pending: boolean;
    pendingKind?: string;
    decision?: RecoveryDecision;
    canResume: boolean;
    reason?: string;
  };
};
export type Chat = ChatRecord & {
  webhook?: import('./webhook-message.ts').WebhookMessage;
};
export type Desktop = {
  id: string;
  status: string;
  mode: string;
  epoch: number;
  agentBusy: boolean;
  frameAt: number;
  frameVersion: number;
  vncReady?: boolean;
  draining: boolean;
  width: number;
  height: number;
  expiresAt: number;
};
export type Skill = {
  name: string;
  description: string;
  source?: string;
  sha256: string;
  bundled: boolean;
};
export type Bot = Pick<
  BotRecord,
  | 'id'
  | 'name'
  | 'templateId'
  | 'role'
  | 'instructions'
  | 'color'
  | 'paused'
  | 'debugEnabled'
  | 'deletingAt'
  | 'sidebar'
  | 'toolPolicyRevision'
  | 'enabledTools'
  | 'avatar'
  | 'modelSelection'
> & {
  effectiveModel?: import('./model-settings.ts').ModelSelection;
  skills?: Skill[];
  workspace?: {
    id: string;
    status: string;
    ready: boolean;
    stopped: boolean;
    blockedByCommand?: string;
  } | null;
  desktop: Desktop | null;
  chats: Chat[];
  tasks: Task[];
  events: BotEvent[];
};
export type { DebugTrace } from './debug-trace.ts';
export type BotEvent = EventRecord;
export type Workspace = {
  executionEnabled?: boolean;
  agentPrewarmEnabled?: boolean;
  agentConfigured: boolean;
  bots: Bot[];
  artifacts: Artifact[];
};
