import type { ModelIntensity } from '../../shared/contracts/model-options.ts';
import { randomUUID } from 'node:crypto';
import {
  isRecord,
  isJsonValue,
  record,
  type JsonObject,
} from '../../shared/contracts/validation.ts';
import type {
  ContentBlock,
  ModelInput,
  ModelResult,
  TranscriptMessage,
  UsageReport,
} from '../../shared/contracts/model.ts';
import type { Credentials } from './workload-identity.ts';
import { ModelRequestError } from './model-failure.ts';

function parts(value: unknown): JsonObject[] {
  if (!Array.isArray(value) || value.some((p) => !isRecord(p) || !isJsonValue(p)))
    throw new Error('Invalid Gemini parts');
  return value as JsonObject[];
}
function media(block: ContentBlock): JsonObject {
  if (block.type === 'text') return { text: block.text };
  if (block.type === 'image' || block.type === 'document')
    return { inlineData: { mimeType: block.source.media_type, data: block.source.data } };
  throw new Error('Unsupported Gemini content');
}
/** Keep signed provider parts intact, in their original order, inside this task only. */
export function geminiContents(messages: TranscriptMessage[]) {
  const calls = new Map<string, { name: string; id?: string }>();
  return messages.map((message) => {
    if (message.role === 'assistant') {
      const saved = message.modelMessages?.[0]?.metadata;
      const replay = record(saved).geminiParts;
      if (replay === undefined) throw new Error('Gemini replay metadata is missing');
      const preserved = parts(replay),
        functions = preserved.filter((p) => p.functionCall !== undefined);
      let index = 0;
      for (const block of message.content)
        if (block.type === 'tool_use') {
          const fn = record(functions[index++]?.functionCall);
          if (fn.name !== block.name) throw new Error('Gemini call replay mismatch');
          calls.set(block.id, {
            name: block.name,
            ...(typeof fn.id === 'string' ? { id: fn.id } : {}),
          });
        }
      if (index !== functions.length) throw new Error('Gemini call replay mismatch');
      return { role: 'model', parts: preserved };
    }
    return {
      role: 'user',
      parts: message.content.map((block): JsonObject => {
        if (block.type !== 'tool_result') return media(block);
        const call = calls.get(block.tool_use_id);
        if (!call) throw new Error('Unknown Gemini tool result');
        const content =
          typeof block.content === 'string'
            ? [{ type: 'text' as const, text: block.content }]
            : block.content;
        const text = content
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('\n');
        const images = content
          .filter((p) => p.type === 'image' || p.type === 'document')
          .map(media);
        return {
          functionResponse: {
            name: call.name,
            ...(call.id ? { id: call.id } : {}),
            response: { output: text, ...(block.is_error ? { error: true } : {}) },
            ...(images.length ? { parts: images } : {}),
          },
        };
      }),
    };
  });
}
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function geminiUsage(value: unknown, model: string): UsageReport {
  const v = record(value),
    base = { provider: 'gemini', model, known: false };
  if (
    !count(v.promptTokenCount) ||
    !count(v.candidatesTokenCount) ||
    !count(v.totalTokenCount) ||
    (v.thoughtsTokenCount !== undefined && !count(v.thoughtsTokenCount)) ||
    (v.cachedContentTokenCount !== undefined && !count(v.cachedContentTokenCount))
  )
    return base;
  return {
    ...base,
    known: true,
    inputTokens: v.promptTokenCount,
    outputTokens: v.candidatesTokenCount + (v.thoughtsTokenCount ?? 0),
    totalTokens: v.totalTokenCount,
    ...(v.thoughtsTokenCount === undefined ? {} : { reasoningTokens: v.thoughtsTokenCount }),
    ...(v.cachedContentTokenCount === undefined
      ? {}
      : { cachedInputTokens: v.cachedContentTokenCount }),
  };
}
export function createGeminiClient({
  model,
  intensity,
  credentials,
  fetch: request = globalThis.fetch,
}: {
  model: string;
  intensity?: ModelIntensity;
  credentials: Credentials;
  fetch?: typeof fetch;
}) {
  if (!/^gemini-[a-zA-Z0-9._-]{1,100}$/.test(model)) throw new Error('Invalid Gemini model ID');
  return async (input: ModelInput): Promise<ModelResult> => {
    let usage: UsageReport = { provider: 'gemini', model, known: false },
      reported = false;
    const report = async () => {
      if (reported) return;
      reported = true;
      try {
        await input.onUsage?.(usage);
      } catch {
        throw new ModelRequestError('callback', { provider: 'gemini', usage });
      }
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const maximum = input.maxOutputTokens ?? 4096;
      if (
        !Number.isInteger(maximum) ||
        maximum < 1 ||
        maximum > 16384 ||
        input.tools.some((t) => t.type !== undefined)
      )
        throw new ModelRequestError('parse', { provider: 'gemini' });
      const body = {
        contents: geminiContents(input.messages),
        systemInstruction: { parts: [{ text: input.system }] },
        ...(input.tools.length
          ? {
              tools: [
                {
                  functionDeclarations: input.tools.map((t) => ({
                    name: t.name,
                    description: t.description ?? '',
                    parametersJsonSchema: t.input_schema ?? { type: 'object', properties: {} },
                  })),
                },
              ],
            }
          : {}),
        toolConfig: {
          functionCallingConfig: { mode: input.toolChoice === 'none' ? 'NONE' : 'AUTO' },
        },
        generationConfig: {
          maxOutputTokens: maximum,
          ...(intensity === undefined ? {} : { thinkingConfig: { thinkingLevel: intensity } }),
        },
      };
      let response: Response;
      try {
        response = await request(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(await credentials.getHeaders()) },
            body: JSON.stringify(body),
            redirect: 'error',
            signal: AbortSignal.timeout(90000),
          },
        );
      } catch {
        throw new ModelRequestError('transport', { provider: 'gemini' });
      }
      if (!response.ok) {
        if (response.status === 401) credentials.invalidate();
        await response.body?.cancel();
        throw new ModelRequestError('http', { provider: 'gemini', httpStatus: response.status });
      }
      reader = response.body?.getReader();
      if (!reader) throw new ModelRequestError('stream', { provider: 'gemini' });
      const decoder = new TextDecoder(),
        preserved: JsonObject[] = [];
      let buffer = '',
        bytes = 0,
        finish: string | undefined,
        textCallbackFailed = false;
      const event = async (raw: string) => {
        if (!raw.trim() || raw.startsWith(':')) return;
        const data = raw
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (!data) return;
        const value: unknown = JSON.parse(data);
        if (!isRecord(value) || value.error)
          throw new ModelRequestError('stream', { provider: 'gemini' });
        if (value.usageMetadata !== undefined) usage = geminiUsage(value.usageMetadata, model);
        if (record(value.promptFeedback).blockReason)
          throw new ModelRequestError('content_filter', { provider: 'gemini' });
        if (value.candidates === undefined) return;
        if (!Array.isArray(value.candidates) || value.candidates.length > 1)
          throw new ModelRequestError('parse', { provider: 'gemini' });
        const candidate = record(value.candidates[0]);
        if (candidate.finishReason !== undefined) {
          if (typeof candidate.finishReason !== 'string') throw new Error();
          finish = candidate.finishReason;
        }
        if (candidate.content !== undefined) {
          for (const part of parts(record(candidate.content).parts)) {
            if (
              Object.keys(part).some(
                (key) => !['text', 'thought', 'thoughtSignature', 'functionCall'].includes(key),
              ) ||
              (part.functionCall === undefined &&
                typeof part.text !== 'string' &&
                typeof part.thoughtSignature !== 'string')
            )
              throw new Error('Unsupported Gemini output');
            preserved.push(part);
            if (part.thought !== true && typeof part.text === 'string' && !textCallbackFailed) {
              try {
                await input.onTextDelta?.(part.text);
              } catch {
                textCallbackFailed = true;
              }
            }
          }
        }
      };
      while (true) {
        const next = await reader.read().catch(() => {
          throw new ModelRequestError('stream', { provider: 'gemini' });
        });
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > 8_000_000) throw new ModelRequestError('parse', { provider: 'gemini' });
        buffer = (buffer + decoder.decode(next.value, { stream: true })).replace(/\r\n/g, '\n');
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          await event(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) await event(buffer);
      if (finish !== 'STOP')
        throw new ModelRequestError(
          finish === 'MAX_TOKENS'
            ? 'output_limit'
            : ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(
                  finish ?? '',
                )
              ? 'content_filter'
              : 'stream',
          { provider: 'gemini' },
        );
      const content: ContentBlock[] = [],
        ids = new Set<string>();
      for (const part of preserved) {
        if (typeof part.text === 'string' && part.thought !== true && part.text)
          content.push({ type: 'text', text: part.text });
        if (part.functionCall !== undefined) {
          const fn = record(part.functionCall);
          if (
            input.toolChoice === 'none' ||
            typeof fn.name !== 'string' ||
            !input.tools.some((t) => t.name === fn.name) ||
            !isRecord(fn.args ?? {})
          )
            throw new Error('Invalid Gemini function call');
          const id = typeof fn.id === 'string' ? fn.id : randomUUID();
          if (!/^[a-zA-Z0-9_-]{1,150}$/.test(id) || ids.has(id))
            throw new Error('Invalid Gemini call ID');
          ids.add(id);
          content.push({ type: 'tool_use', id, name: fn.name, input: record(fn.args) });
        }
      }
      if (!content.length) throw new Error('Empty Gemini response');
      await report();
      return {
        content,
        usage,
        stop_reason: ids.size ? 'tool_use' : 'end_turn',
        modelMessages: [
          {
            role: 'assistant',
            content: content
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join(''),
            metadata: { geminiParts: preserved },
          },
        ],
      };
    } catch (error) {
      let failure =
        error instanceof ModelRequestError
          ? error
          : new ModelRequestError('parse', { provider: 'gemini' });
      try {
        await report();
      } catch {
        failure = new ModelRequestError('callback', { provider: 'gemini' });
      }
      await Promise.resolve()
        .then(() =>
          input.onDiagnostic?.({
            provider: 'gemini',
            phase: 'model',
            state: 'failed',
            code: `model_${failure.kind}`,
            ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
          }),
        )
        .catch(() => {});
      throw new ModelRequestError(failure.kind, {
        provider: 'gemini',
        usage,
        httpStatus: failure.httpStatus,
      });
    } finally {
      await reader?.cancel().catch(() => {});
    }
  };
}
