import type { ModelIntensity } from '../../shared/contracts/model-options.ts';
import { createGeminiClient } from './gemini.ts';
import {
  parseExecutionProfile,
  type ExecutionProfile,
} from '../../shared/contracts/execution-profile.ts';
import { openRouterBody } from './openrouter.ts';
import { providerSupportsTool } from '../../shared/contracts/tool-capability.ts';
import { deploymentModel, providerEnvironment } from './configuration.ts';
import {
  normalizeModelSelection,
  type ModelSelection,
} from '../../shared/contracts/model-settings.ts';
import { resolveDebugOption } from '@tanstack/ai/adapter-internals';
import type { ModelMessage, ContentPart } from '@tanstack/ai';
import type {
  ContentBlock,
  TranscriptMessage,
  ModelInput,
  ToolDefinition,
  ModelResult,
} from '../../shared/contracts/model.ts';
import type { Credentials, CredentialOptions } from './workload-identity.ts';
import type { DebugTrace } from '../../shared/contracts/debug-trace.ts';
import { isRecord, record } from '../../shared/contracts/validation.ts';
import {
  ModelRequestError,
  modelRequestId,
  streamFailureKind,
  type ModelFailureKind,
} from './model-failure.ts';
type ModelDiagnostic = Partial<DebugTrace> & {
  searchCitations?: ReturnType<typeof searchCitations> | null;
  failure?: ModelRequestError;
};
import { modelErrorDetails, modelQuotaExceeded } from '../../shared/contracts/model-error.ts';
import { readJson } from '../connections/http.ts';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { modelUsage } from './model-usage.ts';
import { markModelTiming, withModelTiming } from './model-timing.ts';
import { searchCitations, observeSearchStream } from './search-citations.ts';
import { StreamProcessor } from '@tanstack/ai';
import { createOpenaiChat } from '@tanstack/ai-openai';
import {
  computerUseTool as openaiComputer,
  webSearchTool as openaiSearch,
} from '@tanstack/ai-openai/tools';
import { createAnthropicChat } from '@tanstack/ai-anthropic';
import {
  computerUseTool as anthropicComputer,
  webSearchTool as anthropicSearch,
} from '@tanstack/ai-anthropic/tools';
import { createModelCredentials, validateModelAuthConfig } from './credentials.ts';

const quiet = resolveDebugOption(false);
const diagnostics = new AsyncLocalStorage<ModelDiagnostic>();

// TanStack joins toolset members into computer actions and restores member names
// and toolset_name on replay. The Claude API rejects legacy dimensions and beta
// headers on 5.5. Disable actions the desktop executor does not implement.
function claudeComputer(model: string, tool: ToolDefinition) {
  if (/^claude-(?:sonnet|haiku|opus)-5-5(?:-\d{8})?$/.test(model)) {
    return anthropicComputer({
      type: 'computer_toolset_20260801',
      configs: {
        hold_key: { enabled: false },
        left_mouse_down: { enabled: false },
        left_mouse_up: { enabled: false },
        zoom: { enabled: false },
      },
    });
  }
  const display = {
    name: 'computer' as const,
    display_width_px: tool.display_width_px!,
    display_height_px: tool.display_height_px!,
    display_number: tool.display_number,
  };
  return /^claude-(?:haiku|sonnet)-4-5(?:-\d{8})?$/.test(model)
    ? anthropicComputer({ type: 'computer_20250124', ...display })
    : anthropicComputer({ type: 'computer_20251124', ...display });
}

function contentPart(block: ContentBlock): ContentPart {
  if (block.type === 'text') return { type: 'text', content: block.text };
  if ((block.type === 'image' || block.type === 'document') && block.source?.type === 'base64')
    return {
      type: block.type,
      source: { type: 'data', value: block.source.data, mimeType: block.source.media_type },
      ...(block.title ? { metadata: { filename: block.title } } : {}),
    };
  throw new Error('Unsupported model content.');
}

// Translate the existing task transcript at one boundary. Provider replay data
// (including encrypted reasoning) is kept by TanStack, inside this task only.
export function toModelMessages(messages: TranscriptMessage[]): ModelMessage[] {
  return messages.flatMap((message) => {
    if (message.modelMessages) return message.modelMessages;
    const result: ModelMessage[] = [],
      content: ContentPart[] = [];
    for (const block of message.content) {
      if (block.type === 'tool_result') {
        if (content.length) {
          result.push({ role: message.role, content: content.splice(0) });
        }
        result.push({
          role: 'tool',
          toolCallId: block.tool_use_id,
          content:
            typeof block.content === 'string' ? block.content : block.content.map(contentPart),
          ...(block.is_error
            ? { error: 'Tool failed. Do not repeat an action with an uncertain outcome.' }
            : {}),
        });
      } else content.push(contentPart(block));
    }
    if (content.length) result.push({ role: message.role, content });
    return result;
  });
}

// OpenAI rejects ordinary image inputs alongside native computer screenshots.
// Keep all native call/result pairs for replay, but omit earlier image inputs
// from this request only. The durable transcript still retains their originals.
function computerHistory(messages: ModelMessage[]): ModelMessage[] {
  const computerCalls = new Set(
    messages.flatMap((message) =>
      (message.toolCalls || [])
        .filter((call) => record(call.metadata).openaiUserTool === 'computer')
        .map((call) => call.id),
    ),
  );
  if (
    !messages.some(
      (message) => message.role === 'tool' && computerCalls.has(message.toolCallId ?? ''),
    )
  )
    return messages;
  return messages.map((message) => {
    if (
      (message.role === 'tool' && computerCalls.has(message.toolCallId ?? '')) ||
      !Array.isArray(message.content)
    )
      return message;
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === 'image'
          ? {
              type: 'text',
              content:
                '[Earlier image omitted from this computer turn; the current screen is in the computer result.]',
            }
          : part,
      ),
    };
  });
}

// A fixed-origin transport injects short-lived auth at the last boundary. SDK
// placeholder credentials never leave the process, and response bodies on
// failures cannot reach chat, Workflow logs, or SDK error diagnostics.
export function authenticatedModelFetch({
  provider,
  credentials,
  upstream,
  intensity,
  fetch: request = globalThis.fetch,
}: {
  provider: string;
  credentials: Credentials;
  fetch?: typeof globalThis.fetch;
  upstream?: string;
  intensity?: ModelIntensity;
}): typeof globalThis.fetch {
  const origin =
    provider === 'openai'
      ? 'https://api.openai.com'
      : provider === 'openrouter'
        ? 'https://openrouter.ai'
        : provider === 'anthropic'
          ? 'https://api.anthropic.com'
          : null;
  const path =
    provider === 'openrouter'
      ? '/api/v1/responses'
      : provider === 'openai'
        ? '/v1/responses'
        : '/v1/messages';
  return async (input, init = {}) => {
    try {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.origin !== origin || url.pathname !== path || init.method?.toUpperCase() !== 'POST')
        throw new ModelRequestError('transport', { provider });
      let body = provider === 'openrouter' ? openRouterBody(init.body, upstream) : init.body;
      // The pinned Anthropic SDK drops output_config/thinking modelOptions.
      // Set exact validated effort after serialization; never rely on SDK clamping.
      if (provider === 'anthropic' && intensity !== undefined) {
        if (typeof body !== 'string') throw new Error('Invalid Anthropic body');
        const value: unknown = JSON.parse(body);
        if (!isRecord(value)) throw new Error('Invalid Anthropic body');
        body = JSON.stringify({
          ...value,
          thinking: { type: 'adaptive' },
          output_config: { ...record(value.output_config), effort: intensity },
        });
      }
      const headers = new Headers(init.headers);
      for (const key of ['authorization', 'x-api-key', 'openai-organization', 'openai-project'])
        headers.delete(key);
      markModelTiming('credentials_start');
      let credentialHeaders: Record<string, string>;
      try {
        credentialHeaders = await credentials.getHeaders();
      } finally {
        markModelTiming('credentials_end');
      }
      for (const [key, value] of Object.entries(credentialHeaders)) headers.set(key, value);
      const signal = AbortSignal.any([
        AbortSignal.timeout(90_000),
        ...(init.signal ? [init.signal] : []),
      ]);
      markModelTiming('request_start');
      const response = await request(url.toString(), {
        ...init,
        body,
        headers,
        signal,
        redirect: 'error',
      });
      markModelTiming('response_headers');
      if (!response.ok) {
        const errorBody: unknown = await readJson(response, { maxBytes: 16384 }).catch(() => null);
        const diagnostic = diagnostics.getStore();
        if (diagnostic)
          Object.assign(diagnostic, {
            httpStatus: response.status,
            requestId: modelRequestId(
              response.headers.get('x-request-id') ?? response.headers.get('request-id'),
            ),
            code: [401, 403].includes(response.status)
              ? 'model_auth'
              : response.status === 429
                ? 'model_rate_limit'
                : response.status >= 500
                  ? 'model_unavailable'
                  : 'model_rejected',
          });
        if (diagnostic) Object.assign(diagnostic, modelErrorDetails(errorBody));
        if (response.status === 401) credentials.invalidate();
        await response.body?.cancel().catch(() => {});
        throw new ModelRequestError(modelQuotaExceeded(errorBody) ? 'quota' : 'http', {
          provider,
          httpStatus: response.status,
          requestId:
            response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? undefined,
        });
      }
      const diagnostic = diagnostics.getStore();
      if (diagnostic)
        diagnostic.requestId = modelRequestId(
          response.headers.get('x-request-id') ?? response.headers.get('request-id'),
        );
      return observeSearchStream(response, diagnostics.getStore()?.searchCitations);
    } catch (error) {
      const failure =
        error instanceof ModelRequestError
          ? error
          : new ModelRequestError(
              error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)
                ? 'timeout'
                : 'transport',
              { provider },
            );
      const diagnostic = diagnostics.getStore();
      if (diagnostic)
        Object.defineProperty(diagnostic, 'failure', { value: failure, configurable: true });
      throw failure;
    }
  };
}

export function createModelClient({
  env = process.env,
  credentials,
  fetch,
  selection,
}: CredentialOptions & {
  credentials?: Credentials;
  selection?: ModelSelection & { executionProfile?: ExecutionProfile };
} = {}) {
  const profile =
    selection?.executionProfile === undefined
      ? undefined
      : parseExecutionProfile(selection.executionProfile);
  const shared = profile?.tools === 'shared-v1';
  const selected = selection
    ? normalizeModelSelection({
        provider: selection.provider,
        model: selection.model,
        intensity: selection.intensity,
      })
    : deploymentModel(env);
  env = providerEnvironment(selected.provider, env);
  const { provider } = validateModelAuthConfig(env);
  credentials ||= createModelCredentials({ env, fetch });
  const model = selected.model;
  if (provider === 'gemini')
    return createGeminiClient({ model, credentials, fetch, intensity: selected.intensity });
  const config = {
    fetch: authenticatedModelFetch({
      provider,
      credentials,
      fetch,
      upstream: profile?.upstream,
      intensity: selected.intensity,
    }),
    maxRetries: 0,
    timeout: 90_000,
    logLevel: 'off' as const,
    baseURL:
      provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : provider === 'openai'
          ? 'https://api.openai.com/v1'
          : 'https://api.anthropic.com',
    ...(provider !== 'anthropic'
      ? { organization: null, project: null, midConversationChannels: false }
      : { auth: 'api-key' as const }),
  };
  // Provider model IDs are server configuration. SDK catalogs lag new models;
  // the fixed-origin provider validates the ID without any fallback or retry.
  const adapter =
    provider !== 'anthropic'
      ? createOpenaiChat(
          model as Parameters<typeof createOpenaiChat>[0],
          'transport-managed',
          config,
        )
      : createAnthropicChat(
          model as Parameters<typeof createAnthropicChat>[0],
          'transport-managed',
          config,
        );

  const requestModel = async ({
    messages,
    system,
    tools,
    taskId,
    toolChoice,
    onTextDelta,
    onUsage,
    onDiagnostic,
    onToolActivity,
    maxOutputTokens = 4096,
  }: ModelInput): Promise<ModelResult> =>
    diagnostics.run({ provider, code: 'model_transport' }, async () => {
      // Use the SDK's single-turn adapter and stream processor. Our application
      // loop executes local tools. Native search runs at the provider; it must
      // never be dispatched again through our local executor.
      const searchEnabled = tools.some(
        (tool) => tool.name === 'web_search' && tool.type === 'provider_web_search',
      );
      const citations = searchEnabled ? searchCitations() : null;
      Object.defineProperty(diagnostics.getStore(), 'searchCitations', { value: citations });
      const nativeCalls = new Set<string>();
      const processor = new StreamProcessor();
      let finish: string | null | undefined;
      let stage: ModelFailureKind = 'parse';
      const failedCallbacks = new Set<'text' | 'tool'>();
      const notify = async (kind: 'text' | 'tool', callback: () => unknown) => {
        if (failedCallbacks.has(kind)) return;
        try {
          await callback();
        } catch {
          failedCallbacks.add(kind);
          await Promise.resolve()
            .then(() =>
              onDiagnostic?.({
                provider,
                phase: 'model',
                state: 'failed',
                code: 'model_callback',
              }),
            )
            .catch(() => {});
        }
      };
      let usage = modelUsage(undefined, { provider, model }),
        usageReported = false;
      const reportUsage = async () => {
        if (usageReported) return;
        usageReported = true;
        try {
          await onUsage?.(usage);
        } catch {
          throw new ModelRequestError('callback', { provider, usage });
        }
      };
      try {
        if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 16384)
          throw new ModelRequestError('parse', { provider });
        if (shared && tools.some((tool) => tool.type !== undefined))
          throw new ModelRequestError('parse', { provider });
        if (!shared && tools.some((tool) => !providerSupportsTool(provider, tool.name)))
          throw new ModelRequestError('parse', { provider });
        const stream = adapter.chatStream({
          model,
          ...(toolChoice === 'none' ? { toolChoice } : {}),
          threadId: taskId || randomUUID(),
          runId: randomUUID(),
          messages:
            provider === 'openai' && !shared
              ? computerHistory(toModelMessages(messages))
              : toModelMessages(messages),
          systemPrompts: [system],
          tools: tools.map((tool) =>
            tool.name === 'web_search' && searchEnabled
              ? provider === 'openai'
                ? openaiSearch({ type: 'web_search' })
                : anthropicSearch({
                    type: 'web_search_20250305',
                    name: 'web_search',
                    max_uses: 5,
                  })
              : tool.name === 'computer' && !shared
                ? provider === 'openai'
                  ? openaiComputer({ type: 'computer' })
                  : claudeComputer(model, tool)
                : {
                    name: tool.name,
                    description: tool.description ?? '',
                    // Anthropic's adapter emits required:null when omitted,
                    // which is not valid JSON Schema. Keep optional roots explicit.
                    inputSchema: {
                      ...(tool.input_schema ?? { type: 'object', properties: {} }),
                      required: tool.input_schema?.required ?? [],
                    },
                  },
          ),
          logger: quiet,
          modelOptions:
            provider !== 'anthropic'
              ? {
                  ...(selected.intensity === undefined
                    ? {}
                    : { reasoning: { effort: selected.intensity } }),
                  store: false,
                  max_output_tokens: maxOutputTokens,
                  parallel_tool_calls: false,
                  include: ['reasoning.encrypted_content'],
                  ...(searchEnabled ? { max_tool_calls: 5 } : {}),
                }
              : { max_tokens: maxOutputTokens },
        });
        stage = 'stream';
        for await (const chunk of stream) {
          if (
            chunk.type === 'TEXT_MESSAGE_CONTENT' &&
            typeof chunk.delta === 'string' &&
            chunk.delta.length > 0
          )
            markModelTiming('first_text');
          if (chunk.type === 'RUN_FINISHED' || chunk.type === 'RUN_ERROR')
            usage = modelUsage(chunk.usage, {
              provider,
              model,
              leftover: chunk.metadata?.tanstack?.usage,
            });
          if (chunk.type === 'RUN_ERROR') {
            Object.assign(
              diagnostics.getStore() ?? {},
              modelErrorDetails(chunk.rawEvent ?? chunk.error ?? chunk),
            );
            throw (
              diagnostics.getStore()?.failure ??
              new ModelRequestError(streamFailureKind(chunk), { provider })
            );
          }
          if (chunk.type === 'RUN_FINISHED') finish = chunk.finishReason;
          try {
            processor.processChunk(chunk);
          } catch {
            throw new ModelRequestError('parse', { provider });
          }
          if (chunk.type === 'TOOL_CALL_START' && chunk.metadata?.providerExecuted) {
            if (!searchEnabled || chunk.toolCallName !== 'web_search')
              throw new ModelRequestError('parse', { provider });
            nativeCalls.add(chunk.toolCallId);
            await notify('tool', () => onToolActivity?.('web_search', 'started'));
          }
          if (chunk.type === 'TOOL_CALL_END' && nativeCalls.has(chunk.toolCallId))
            await notify('tool', () => onToolActivity?.('web_search', 'finished'));
          // Reasoning and tool argument deltas stay private to the task runtime.
          if (chunk.type === 'TEXT_MESSAGE_CONTENT' && typeof chunk.delta === 'string')
            await notify('text', () => onTextDelta?.(chunk.delta));
        }
        if (finish !== 'stop' && finish !== 'tool_calls')
          throw new ModelRequestError(
            finish === 'length'
              ? 'output_limit'
              : finish === 'content_filter'
                ? 'content_filter'
                : 'stream',
            { provider },
          );
        stage = 'parse';
        const modelMessages = processor.toModelMessages().filter((m) => m.role === 'assistant');
        const content: ContentBlock[] = [];
        for (const message of modelMessages) {
          if (typeof message.content === 'string' && message.content)
            content.push({ type: 'text', text: message.content });
          else if (Array.isArray(message.content))
            for (const part of message.content) {
              if (part.type === 'text') content.push({ type: 'text', text: part.content });
            }
          for (const call of message.toolCalls || []) {
            if (record(call.metadata).providerExecuted) {
              if (!searchEnabled || call.function.name !== 'web_search')
                throw new Error('Unexpected provider tool');
              continue;
            }
            if (
              shared &&
              (toolChoice === 'none' || !tools.some((tool) => tool.name === call.function.name))
            )
              throw new Error('Unadvertised shared tool');
            if (!shared && !providerSupportsTool(provider, call.function.name))
              throw new Error('Unsupported provider tool');
            if (!shared && call.function.name === 'web_search')
              throw new Error('Search must execute at the provider');
            const input: unknown = JSON.parse(call.function.arguments);
            if (!isRecord(input)) throw new Error();
            content.push({
              type: 'tool_use',
              id: call.id,
              name: call.function.name,
              input,
              ...(!shared && provider === 'openai' && call.function.name === 'computer'
                ? { computerProtocol: 'openai' }
                : {}),
            });
          }
        }
        if (!content.length) throw new Error();
        citations?.appendTo(content);
        await reportUsage();
        return {
          content,
          modelMessages,
          usage,
          stop_reason: finish === 'tool_calls' ? 'tool_use' : 'end_turn',
        };
      } catch (error) {
        if (!usage.known && record(error).usage)
          usage = modelUsage(record(error).usage, { provider, model });
        let accountingFailure: ModelRequestError | undefined;
        try {
          await reportUsage();
        } catch {
          accountingFailure = new ModelRequestError('callback', { provider, usage });
        }
        const original = accountingFailure ?? diagnostics.getStore()?.failure ?? error;
        const failure = new ModelRequestError(
          original instanceof ModelRequestError ? original.kind : stage,
          {
            provider,
            ...(original instanceof ModelRequestError ? { httpStatus: original.httpStatus } : {}),
            requestId:
              original instanceof ModelRequestError
                ? (original.requestId ?? diagnostics.getStore()?.requestId)
                : diagnostics.getStore()?.requestId,
            usage,
          },
        );
        await Promise.resolve()
          .then(() =>
            onDiagnostic?.({
              ...diagnostics.getStore(),
              phase: 'model',
              state: 'failed',
              ...(failure.kind === 'http' ? {} : { code: `model_${failure.kind}` }),
            }),
          )
          .catch(() => {});
        throw failure;
      }
    });
  return (input: ModelInput): Promise<ModelResult> =>
    withModelTiming(
      { enabled: env.MODEL_TIMING_ENABLED === 'true', provider, taskId: input.taskId },
      () => requestModel(input),
    );
}
