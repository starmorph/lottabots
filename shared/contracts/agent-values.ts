import type { ModelMessage } from '@tanstack/ai';
import type {
  ActionResult,
  AgentState,
  Checkpoint,
  ContentBlock,
  ModelResult,
  ToolRequest,
  ToolResult,
  ToolUseBlock,
  TranscriptMessage,
  UsageReport,
} from './model.ts';
import type { ModelConfiguration, RecoveryState } from './entities.ts';
import type { MessageContext } from './message.ts';
import { parseExecutionProfile } from './execution-profile.ts';
import { isModelProvider } from './model-settings.ts';
import { modelIntensity } from './model-options.ts';
import { isInteger, isJsonValue, isRecord } from './validation.ts';
import { parseOnboardingSnapshot } from './onboarding.ts';
import { AgentStop } from './agent-stop.ts';

const fail = (): never => {
  throw new AgentStop('Invalid sandbox agent value');
};
const string = (value: unknown): string => (typeof value === 'string' ? value : fail());
const boolean = (value: unknown): boolean => (typeof value === 'boolean' ? value : fail());
const integer = (value: unknown): number => (isInteger(value) && value >= 0 ? value : fail());
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : fail());
const strings = (value: unknown): string[] => array(value).map(string);
const object = (value: unknown): Record<string, unknown> =>
  isRecord(value) && isJsonValue(value) ? value : fail();
const jsonArray = (value: unknown): unknown[] =>
  Array.isArray(value) && isJsonValue(value) ? value : fail();

export function toolUse(value: unknown): ToolUseBlock {
  const v = object(value);
  if (
    v.type !== 'tool_use' ||
    (v.computerProtocol !== undefined && v.computerProtocol !== 'openai')
  )
    fail();
  return {
    type: 'tool_use',
    id: string(v.id),
    name: string(v.name),
    input: object(v.input),
    ...(v.computerProtocol === 'openai' ? { computerProtocol: 'openai' } : {}),
  };
}
function blocks(value: unknown, depth = 0): ContentBlock[] {
  if (depth > 32) fail();
  return array(value).map((raw): ContentBlock => {
    const v = object(raw);
    switch (v.type) {
      case 'text':
        return { type: 'text', text: string(v.text) };
      case 'image':
      case 'document': {
        const source = object(v.source);
        if (source.type !== 'base64') fail();
        return {
          type: v.type,
          ...(v.title === undefined ? {} : { title: string(v.title) }),
          source: {
            type: 'base64',
            media_type: string(source.media_type),
            data: string(source.data),
          },
        };
      }
      case 'tool_use':
        return toolUse(v);
      case 'tool_result':
        return {
          type: 'tool_result',
          tool_use_id: string(v.tool_use_id),
          content: typeof v.content === 'string' ? v.content : blocks(v.content, depth + 1),
          ...(v.is_error === undefined ? {} : { is_error: boolean(v.is_error) }),
          ...(v.preserveImage === undefined ? {} : { preserveImage: boolean(v.preserveImage) }),
        };
      default:
        return fail();
    }
  });
}

/** Provider replay is JSON, with its typed envelope checked and opaque signed
 * metadata retained byte-for-byte at the string level. Never normalize signatures. */
function replay(value: unknown): ModelMessage[] {
  return jsonArray(value).map((raw) => {
    const { createdAt, ...message } = object(raw);
    validateReplay(message);
    if (createdAt === undefined) return message;
    // TanStack emits Date timestamps. The RPC and persisted journal encode them
    // as ISO strings; restore the typed envelope without touching signed metadata.
    if (typeof createdAt !== 'string') return fail();
    const timestamp = new Date(createdAt);
    if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== createdAt)
      return fail();
    return { ...message, createdAt: timestamp };
  });
}
function validateReplay(raw: unknown): asserts raw is ModelMessage {
  const v = object(raw);
  if (!['user', 'assistant', 'tool'].includes(string(v.role))) fail();
  if (v.content !== null && typeof v.content !== 'string') {
    for (const rawPart of array(v.content)) {
      const part = object(rawPart);
      if (part.type === 'text') string(part.content);
      else {
        if (!['image', 'audio', 'video', 'document'].includes(string(part.type))) fail();
        const source = object(part.source);
        if (source.type === 'data') {
          string(source.value);
          string(source.mimeType);
        } else if (source.type === 'url') string(source.value);
        else if (source.type === 'file') string(source.value);
        else fail();
        if (source.mimeType !== undefined) string(source.mimeType);
        if (source.provider !== undefined) string(source.provider);
        if (part.id !== undefined) string(part.id);
      }
    }
  }
  for (const key of ['id', 'name', 'toolCallId', 'error'] as const)
    if (v[key] !== undefined) string(v[key]);
  if (v.metadata !== undefined) object(v.metadata);
  if (v.toolCalls !== undefined)
    for (const rawCall of array(v.toolCalls)) {
      const call = object(rawCall),
        fn = object(call.function);
      string(call.id);
      if (call.type !== 'function') fail();
      string(fn.name);
      string(fn.arguments);
    }
  if (v.thinking !== undefined)
    for (const rawThought of array(v.thinking)) {
      const thought = object(rawThought);
      string(thought.content);
      if (thought.signature !== undefined) string(thought.signature);
      if (thought.redacted !== undefined) boolean(thought.redacted);
    }
  if (v.blockOrder !== undefined)
    for (const rawBlock of array(v.blockOrder)) {
      const block = object(rawBlock);
      if (block.type === 'thinking') integer(block.index);
      else if (block.type === 'text') integer(block.length);
      else if (block.type === 'tool-call') string(block.id);
      else fail();
    }
  // The outer decoder restores createdAt separately. Structured UI output is not
  // emitted by this application's provider adapters.
  if (v.createdAt !== undefined || v.structuredOutput !== undefined) fail();
  if (v.midConversationChange !== undefined) {
    const change = object(v.midConversationChange);
    for (const key of ['tools', 'toolsAdded', 'systemPrompts'])
      if (change[key] !== undefined) strings(change[key]);
  }
}
export function agentMessages(value: unknown): TranscriptMessage[] {
  return array(value).map((raw) => {
    const v = object(raw);
    if (v.role !== 'user' && v.role !== 'assistant') return fail();
    return {
      role: v.role,
      content: blocks(v.content),
      ...(v.modelMessages === undefined ? {} : { modelMessages: replay(v.modelMessages) }),
    };
  });
}
function usage(value: unknown): UsageReport {
  const v = object(value),
    result: UsageReport = { known: boolean(v.known) };
  if (v.provider !== undefined) result.provider = string(v.provider);
  if (v.model !== undefined) result.model = string(v.model);
  for (const key of [
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'cachedInputTokens',
    'cacheWriteInputTokens',
    'reasoningTokens',
  ] as const)
    if (v[key] !== undefined) result[key] = integer(v[key]);
  return result;
}
/** Accounting callbacks use the same numeric allowlist as the trusted worker. */
export function agentUsage(value: unknown): UsageReport {
  const result = usage(value);
  if (
    !isModelProvider(result.provider) ||
    !result.model ||
    result.model.length > 120 ||
    !/^[a-zA-Z0-9._:/-]+$/.test(result.model)
  )
    fail();
  if (
    result.known &&
    [result.inputTokens, result.outputTokens, result.totalTokens].some(
      (count) => count === undefined,
    )
  )
    fail();
  return result;
}
export function modelResult(value: unknown): ModelResult {
  const v = object(value);
  return {
    content: blocks(v.content),
    stop_reason: string(v.stop_reason),
    ...(v.modelMessages === undefined ? {} : { modelMessages: replay(v.modelMessages) }),
    ...(v.usage === undefined ? {} : { usage: usage(v.usage) }),
  };
}
export function checkpoint(value: unknown): Checkpoint | null {
  if (value === null) return null;
  const v = object(value),
    turn = integer(v.turn);
  if (turn > 40) fail();
  return {
    turn,
    messages: agentMessages(v.messages),
    attachmentsLoaded: boolean(v.attachmentsLoaded),
  };
}
export function toolRequest(value: unknown): ToolRequest {
  const v = object(value);
  return {
    name: string(v.name),
    args: object(v.args),
    callId: string(v.callId),
    ...(v.epoch === undefined ? {} : { epoch: integer(v.epoch) }),
  };
}
export function toolResult(value: unknown): ToolResult {
  const v = object(value);
  return {
    ...v,
    ...(v.modelContent === undefined ? {} : { modelContent: blocks(v.modelContent) }),
    ...(v.isError === undefined ? {} : { isError: boolean(v.isError) }),
  };
}
export function actionResult(value: unknown): ActionResult {
  const v = object(value),
    result: ActionResult = {};
  for (const key of ['jpeg', 'text', 'error'] as const)
    if (v[key] !== undefined) result[key] = string(v[key]);
  return result;
}
function configuration(value: unknown): ModelConfiguration {
  const v = object(value);
  if (v.protocolVersion !== 1 || !isModelProvider(v.provider)) fail();
  const model = string(v.model),
    provider = v.provider;
  if (!isModelProvider(provider)) return fail();
  const intensity = modelIntensity(v.intensity, provider, model);
  return {
    provider,
    model,
    protocolVersion: 1,
    ...(intensity === undefined ? {} : { intensity }),
    ...(v.executionProfile === undefined
      ? {}
      : { executionProfile: parseExecutionProfile(v.executionProfile) }),
  };
}
function recovery(value: unknown): RecoveryState {
  const v = object(value);
  if (v.version !== 1) fail();
  return {
    version: 1,
    status: string(v.status),
    revision: integer(v.revision),
    resumeCount: integer(v.resumeCount),
    operations: integer(v.operations),
    bytes: integer(v.bytes),
    ...(v.turn === undefined ? {} : { turn: integer(v.turn) }),
    ...(v.pending === undefined ? {} : { pending: v.pending === null ? null : string(v.pending) }),
    ...(v.modelFingerprint === undefined ? {} : { modelFingerprint: string(v.modelFingerprint) }),
    ...(v.modelConfiguration === undefined
      ? {}
      : { modelConfiguration: configuration(v.modelConfiguration) }),
  };
}
function reply(value: unknown): MessageContext {
  const v = object(value),
    result: MessageContext = { id: string(v.id), kind: string(v.kind), content: string(v.content) };
  if (v.reactions !== undefined) result.reactions = strings(v.reactions);
  if (v.streamState !== undefined) result.streamState = string(v.streamState);
  if (v.replyTo !== undefined) {
    const quote = object(v.replyTo);
    result.replyTo = {
      id: string(quote.id),
      kind: string(quote.kind),
      content: string(quote.content),
    };
  }
  return result;
}
export function agentState(value: unknown): AgentState {
  const v = object(value),
    result: AgentState = {};
  for (const key of ['mode', 'taskId', 'prompt'] as const)
    if (v[key] !== undefined) result[key] = string(v[key]);
  if (v.driveFilesAvailable !== undefined)
    result.driveFilesAvailable = boolean(v.driveFilesAvailable);
  if (v.stopped !== undefined) result.stopped = boolean(v.stopped);
  if (v.epoch !== undefined) result.epoch = integer(v.epoch);
  if (v.enabledTools !== undefined) result.enabledTools = strings(v.enabledTools);
  for (const key of ['history', 'skills', 'notes', 'connectorTools'] as const)
    if (v[key] !== undefined) result[key] = jsonArray(v[key]);
  if (v.routines !== undefined) result.routines = v.routines;
  if (v.onboarding !== undefined) {
    if (v.bot !== undefined && object(v.bot).multiplayerExecution !== undefined) fail();
    result.onboarding = parseOnboardingSnapshot(v.onboarding);
  }
  if (v.bot !== undefined) {
    const bot = object(v.bot);
    result.bot = {
      id: string(bot.id),
      name: string(bot.name),
      instructions: string(bot.instructions),
      ...(bot.debugEnabled === undefined ? {} : { debugEnabled: boolean(bot.debugEnabled) }),
    };
  }
  if (result.onboarding && result.onboarding.botId !== result.bot?.id) fail();
  if (v.task !== undefined) {
    const task = object(v.task);
    result.task = {
      id: string(task.id),
      ...(task.replyTo === undefined ? {} : { replyTo: reply(task.replyTo) }),
      ...(task.modelConfiguration === undefined
        ? {}
        : { modelConfiguration: configuration(task.modelConfiguration) }),
      ...(task.recovery === undefined ? {} : { recovery: recovery(task.recovery) }),
    };
  }
  for (const key of ['attachments', 'teammates'] as const)
    if (v[key] !== undefined)
      result[key] = array(v[key]).map((raw) => {
        const item = object(raw);
        return { id: string(item.id), name: string(item.name) };
      });
  if (v.desktop !== undefined) {
    const desktop = v.desktop === null ? null : object(v.desktop);
    result.desktop =
      desktop === null
        ? null
        : { status: string(desktop.status), stopped: boolean(desktop.stopped) };
  }
  if (v.workspace !== undefined) {
    const workspace = v.workspace === null ? null : object(v.workspace);
    result.workspace =
      workspace === null
        ? null
        : {
            ready: boolean(workspace.ready),
            stopped: boolean(workspace.stopped),
            ...(workspace.sandboxId === undefined
              ? {}
              : { sandboxId: workspace.sandboxId === null ? null : string(workspace.sandboxId) }),
          };
  }
  if (v.codingAgent !== undefined) {
    if (v.codingAgent !== 'builtin' && v.codingAgent !== 'codex' && v.codingAgent !== 'claude_code')
      fail();
    else result.codingAgent = v.codingAgent;
  }
  if (v.sandboxCredentials !== undefined)
    result.sandboxCredentials = array(v.sandboxCredentials).map((raw) => {
      const item = object(raw);
      return {
        id: string(item.id),
        domain: string(item.domain),
        methods: strings(item.methods),
        paths: strings(item.paths),
      };
    });
  if (v.recentCommandResults !== undefined)
    result.recentCommandResults = array(v.recentCommandResults).map((raw) => {
      const item = object(raw);
      return {
        taskId: string(item.taskId),
        resultId: string(item.resultId),
        digest: string(item.digest),
        callId: string(item.callId),
      };
    });
  return result;
}
