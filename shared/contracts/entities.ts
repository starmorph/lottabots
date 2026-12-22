import type { ExecutionProfile } from './execution-profile.ts';
import type { AvatarRecipe } from './avatar.ts';
import type { ToolPolicy, CoreToolId } from './tool-capability.ts';
import type { MessageContext } from './message.ts';
import type { ModelSelection } from './model-settings.ts';
import type { DebugTrace } from './debug-trace.ts';

export type Authorization = { userId: string; workspaceId: string; authorizationVersion: number };
export type Sidebar = {
  pinned?: boolean;
  hidden?: boolean;
  unread?: boolean;
  unreadFromId?: string | null;
  section?: string;
  order?: number;
  readThroughSeq?: string;
};
export type BotRecord = {
  /** Trusted template enrollment, never inferred from an editable name. */
  templateId?: string;
  createdAt?: number;
  onboarding?: import('./onboarding.ts').OnboardingProgress;
  /** Server-created isolated workspace for one shared conversation; never accepted from profiles. */
  multiplayerExecution?: {
    threadId: string;
    sourceBotId: string;
    requesterUserId: string;
    requesterWorkspaceId: string;
  };
  id: string;
  name: string;
  instructions: string;
  color: string;
  role?: string;
  profileVersion?: number;
  avatar?: AvatarRecipe;
  debugEnabled?: boolean;
  model?: string;
  modelSelection?: ModelSelection | null;
  paused: boolean;
  toolPolicyVersion?: number;
  toolPolicyRevision: number;
  enabledTools: CoreToolId[];
  toolPolicyMigratedAt?: number;
  sidebar?: Sidebar;
  creationRequestId?: string;
  creationInputHash?: string;
  deletedAt?: number;
  deletingAt?: number;
  previousDefaultInstructions?: string;
};
export type ChatRecord = MessageContext & {
  time: number;
  taskId?: string;
  fromBotId?: string;
  toBotId?: string;
  childTaskId?: string;
  artifactIds?: string[];
  clientRequestId?: string;
  reminderId?: string;
};
export type EventRecord = {
  id: string;
  time: number;
  kind: string;
  content: string;
  taskId?: string;
  phase?: string;
  state?: string;
  tool?: string;
  trace?: DebugTrace;
};
export type ModelConfiguration = {
  intensity?: import('./model-options.ts').ModelIntensity;
  provider: string;
  model: string;
  protocolVersion: 1;
  executionProfile?: ExecutionProfile;
};
export type RecoveryState = {
  version: 1;
  status: string;
  revision: number;
  turn?: number;
  resumeCount: number;
  operations: number;
  bytes: number;
  pending?: string | null;
  modelConfiguration?: ModelConfiguration;
  modelFingerprint?: string;
};
export type PartialReply = {
  id: string;
  text: string;
  updatedAt: number;
  turn: number;
  state: string;
  modelAttempt?: number;
};
export type TaskRecord = {
  id: string;
  botId: string;
  prompt: string;
  artifactIds: string[];
  parentId: string | null;
  rootId: string;
  depth: number;
  createdAt: number;
  status: string;
  result: string | null;
  toolPolicy?: ToolPolicy;
  /** Only startup migration sets this for tasks created before model snapshots. */
  legacyModelConfiguration?: boolean;
  modelConfiguration?: ModelConfiguration;
  configVersion?: string;
  authorization?: Authorization;
  replyTo?: MessageContext;
  attemptId?: string | null;
  executionId?: string | null;
  executionDeadlineAt?: number;
  startedAt?: number;
  finishedAt?: number | null;
  deletedAt?: number;
  cancelReason?: string;
  recovery?: RecoveryState;
  partialReply?: PartialReply;
  workflowId?: string | null;
  supersededByTaskId?: string;
  /** Set when you send a queued message now; it runs before earlier queued work. */
  sendNowAt?: number;
  restoreQuarantined?: boolean;
  sessionId?: string | null;
  desktopEpoch?: number | null;
  workspaceRequest?: { callId: string; reason: string };
  /** Residency alone is resumable only after startup is confirmed and before sandbox tools run. */
  agentWorkspace?: { sessionId: string; ready: boolean; usedTools: boolean };
  computerRequest?: { callId: string; reason: string };
  routine?: {
    kind: string;
    id?: string;
    occurrenceKey?: string;
    occurrenceId?: string;
    configVersion?: string;
    budgetReservation?: {
      day: string;
      timeZone: string;
      amountMicros: number;
      rateVersion: string | null;
      expiresAt: number;
    };
    scheduleVersion?: number;
  };
  modelUsage?: Record<string, import('./model.ts').UsageReport>;
};
export type ArtifactRecord = {
  seriesId?: string;
  version?: number;
  replacesArtifactId?: string;
  previewArtifactId?: string;
  id: string;
  name: string;
  mime: string;
  bytes: number;
  sha256: string;
  createdAt: number;
  botId: string | null;
  taskId: string | null;
  description: string;
};
export type DesktopRecord = {
  id: string;
  botId: string;
  token: string;
  status: string;
  stopped: boolean;
  sandboxId: string | null;
  createdAt: number;
  expiresAt: number;
  desktopRunId?: string;
  projectDriveId?: string;
  workspaceClaimed?: boolean;
  cleanupConfirmed?: boolean;
  computerRequested: boolean;
  workspaceReady: boolean;
  createdForTaskId?: string;
  startAuthorization?: {
    attemptId?: string;
    executionId?: string;
    capability?: string;
    purpose?: 'agent';
  };
  restoreSourceSandboxId?: string;
};

export type BotTombstone = {
  id: string;
  name: string;
  deletedAt: number;
  paused: true;
  creationRequestId?: string;
};
