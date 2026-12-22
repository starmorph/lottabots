import type { ModelMessage } from '@tanstack/ai';
import type { ArtifactRecord, BotRecord, TaskRecord } from './entities.ts';
import type { DebugTrace } from './debug-trace.ts';
import type { OnboardingSnapshot } from './onboarding.ts';
import type { JsonObject } from './validation.ts';

export type TextBlock = { type: 'text'; text: string };
export type MediaBlock = {
  type: 'image' | 'document';
  title?: string;
  source: { type: 'base64'; media_type: string; data: string };
};
export type ToolUseBlock = {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
  computerProtocol?: 'openai';
};
export type ToolResultBlock = {
  type: 'tool_result';
  tool_use_id: string;
  content: string | ContentBlock[];
  is_error?: boolean;
  preserveImage?: boolean;
};
export type ContentBlock = TextBlock | MediaBlock | ToolUseBlock | ToolResultBlock;
export type TranscriptMessage = {
  role: 'user' | 'assistant';
  content: ContentBlock[];
  modelMessages?: ModelMessage[];
};
export type ToolDefinition = {
  name: string;
  description?: string;
  input_schema?: JsonObject;
  type?: string;
  display_width_px?: number;
  display_height_px?: number;
  display_number?: number;
};
export type UsageReport = {
  provider?: string;
  model?: string;
  known: boolean;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningTokens?: number;
};
export type ModelCallbacks = {
  maxOutputTokens?: number;
  onTextDelta?: (delta: string) => void | Promise<unknown>;
  onUsage?: (usage: UsageReport) => void | Promise<unknown>;
  onDiagnostic?: (diagnostic: DebugTrace) => void | Promise<unknown>;
  onToolActivity?: (name: string, status: string) => void | Promise<unknown>;
};
export type ModelInput = ModelCallbacks & {
  messages: TranscriptMessage[];
  system: string;
  tools: ToolDefinition[];
  taskId?: string;
  /** Diagnostics may advertise tools while forbidding their execution. */
  toolChoice?: 'none';
};
export type ModelResult = {
  content: ContentBlock[];
  modelMessages?: ModelMessage[];
  usage?: UsageReport;
  stop_reason: string;
};
export type AgentState = {
  driveFilesAvailable?: boolean;
  onboarding?: OnboardingSnapshot;
  stopped?: boolean;
  mode?: string;
  epoch?: number;
  taskId?: string;
  prompt?: string;
  bot?: Pick<BotRecord, 'id' | 'name' | 'instructions' | 'debugEnabled' | 'multiplayerExecution'>;
  task?: Pick<TaskRecord, 'id' | 'replyTo' | 'modelConfiguration' | 'recovery'>;
  history?: unknown[];
  recentCommandResults?: { taskId: string; resultId: string; digest: string; callId: string }[];
  attachments?: Pick<ArtifactRecord, 'id' | 'name'>[];
  enabledTools?: string[];
  desktop?: { status: string; stopped: boolean } | null;
  workspace?: { ready: boolean; stopped: boolean; sandboxId?: string | null } | null;
  skills?: unknown[];
  notes?: unknown[];
  routines?: unknown;
  connectorTools?: unknown[];
  sandboxCredentials?: { id: string; domain: string; methods: string[]; paths: string[] }[];
  codingAgent?: 'codex' | 'claude_code' | 'builtin';
  teammates?: { id: string; name: string }[];
};
export type ToolResult = Record<string, unknown> & {
  modelContent?: ContentBlock[];
  error?: unknown;
  isError?: boolean;
};
export type ActionResult = { jpeg?: string; text?: string; error?: string };
export type ToolRequest = {
  name: string;
  args: Record<string, unknown>;
  callId: string;
  epoch?: number;
};
export type Checkpoint = {
  turn: number;
  messages: TranscriptMessage[];
  attachmentsLoaded: boolean;
};
export type Recovery = {
  deliveryVersion?: number;
  load: () => Promise<Checkpoint | null>;
  checkpoint: (checkpoint: Checkpoint) => Promise<void>;
  run: <T>(key: string, input: unknown, fn: () => Promise<T>) => Promise<T>;
};
export type AgentOptions = {
  retryWait?: (ms: number) => Promise<unknown>;
  getState: () => Promise<AgentState>;
  action: (input: unknown, epoch?: number) => Promise<ActionResult>;
  event: (kind: string, text: string, metadata?: Record<string, unknown>) => Promise<unknown>;
  tool: (input: ToolRequest) => Promise<ToolResult>;
  modelRequest: (
    messages: TranscriptMessage[],
    state: AgentState,
    callbacks?: ModelCallbacks,
  ) => Promise<ModelResult>;
  startComputer?: (input: { callId: string; reason: unknown }) => Promise<ToolResult>;
  skillOperation?: (input: Omit<ToolRequest, 'epoch'>) => Promise<ToolResult>;
  recovery?: Recovery;
  stepTurn?: number;
  maxTurns?: number;
};
