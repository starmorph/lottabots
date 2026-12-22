import { randomInt, randomUUID } from 'node:crypto';
import type { TranscriptMessage, ModelInput, ModelResult } from '../../shared/contracts/model.ts';
import { record, isRecord } from '../../shared/contracts/validation.ts';
import { readResponseJson } from '../http/response-body.ts';
import { diagnosticTools } from './tool-diagnostics.ts';
import { createModelClient } from './model.ts';
import type { ExecutionProfile } from '../../shared/contracts/execution-profile.ts';
import type { ModelTestIssue } from '../../shared/contracts/workflow-setup.ts';
import { debugTrace, type DebugTrace } from '../../shared/contracts/debug-trace.ts';
import { ModelRequestError } from './model-failure.ts';

class ProbeError extends Error {
  readonly issue: ModelTestIssue;
  readonly step?: string;
  readonly trace?: DebugTrace;
  constructor(issue: ModelTestIssue, step?: string, trace?: DebugTrace) {
    super('Tool check failed');
    this.issue = issue;
    this.step = step;
    this.trace = trace;
  }
}

// Only these fixed codes may cross the Workflow boundary.
export function probeFailure(error: unknown) {
  const modelIssue = probeIssue(error);
  if (!(error instanceof ProbeError)) return { modelIssue };
  const { step, trace } = error;
  const routeIssue =
    trace?.reason === 'route_privacy'
      ? 'privacy'
      : trace?.reason === 'route_parameters'
        ? 'parameters'
        : 'route';
  return {
    modelIssue: modelIssue === 'route' ? routeIssue : modelIssue,
    step,
    httpStatus: trace?.httpStatus,
    reason: trace?.reason,
    parameter: trace?.parameter,
    providerCode: trace?.providerCode,
  };
}

function probeIssue(error: unknown): ModelTestIssue | undefined {
  if (error instanceof ProbeError) return error.issue;
  if (!(error instanceof ModelRequestError)) return;
  if (error.kind === 'quota' || error.httpStatus === 402) return 'credits';
  if (error.httpStatus === 401 || error.httpStatus === 403) return 'access';
  if (error.httpStatus === 429) return 'rate';
  if (error.kind === 'context_limit' || error.kind === 'output_limit') return error.kind;
  if (error.httpStatus === 404) return 'route';
  if (error.kind === 'timeout' || error.kind === 'transport' || (error.httpStatus ?? 0) >= 500)
    return 'service';
  if (error.kind === 'content_filter') return 'filtered';
  if (error.kind === 'stream' || error.kind === 'parse') return 'response';
  if (error.kind === 'http') return 'request';
  return;
}
const squares = [
  {
    color: 'red',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAAAxElEQVR42u3RMQ0AAAjAsPk3DTLgaDIFa1M6zAIAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABAADAAgAABACAAAAQAAACAEAAAAgAAAEAIAAABACAAAAQAAACAEAAAAgAAAEAIAAABACAAAAQAAACAEAAAAgAAAEAIAAABACAAAAQAAACAEAAAAjAixYgaMOy89oM6gAAAABJRU5ErkJggg==',
  },
  {
    color: 'blue',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAAAxElEQVR42u3RMQ0AAAjAsPk3DTLgaDIFazU6zQIAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABACAAAAQAgAAAEAAAAgBAAAAIAAABAADAAgAABACAAAAQAAACAEAAAAgAAAEAIAAABACAAAAQAAACAEAAAAgAAAEAIAAABACAAAAQAAACAEAAAAgAAAEAIAAABACAAAAQAAACAEAAAAjAgxaY6MOyPWy6nwAAAABJRU5ErkJggg==',
  },
];
export async function toolRoute(
  model: string,
  headers: Record<string, string>,
  request: typeof fetch = fetch,
) {
  const response = await request('https://openrouter.ai/api/v1/models/' + model + '/endpoints', {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ProbeError(
      probeIssue(new ModelRequestError('http', { httpStatus: response.status })) ?? 'route',
      'routing',
    );
  }
  const { endpoints } = record(record(await readResponseJson(response, 1048576)).data);
  if (!Array.isArray(endpoints)) throw Error();
  const publisher = model.split('/')[0];
  let first: string | undefined;
  for (const entry of endpoints as unknown[]) {
    if (
      isRecord(entry) &&
      entry.model_id === model &&
      entry.status === 0 &&
      Array.isArray(entry.supported_parameters) &&
      entry.supported_parameters.includes('tools') &&
      typeof entry.tag === 'string' &&
      /^[a-z0-9][a-z0-9._/-]{0,119}$/.test(entry.tag) &&
      !Object.values(headers).some((h) => entry.tag === h.replace(/^Bearer /, ''))
    ) {
      // Prefer the publisher's standard route over arbitrary endpoint list order.
      if (entry.tag === publisher) return entry.tag;
      first ??= entry.tag;
    }
  }
  if (first) return first;
  throw new ProbeError('route');
}
// Exercise the same tool definitions and transcript serialization used during a
// task. No user messages, tool executors, sandbox or checkpoint writes.
export async function exerciseTools(
  client: (input: ModelInput) => Promise<ModelResult>,
  provider: string,
  profile: ExecutionProfile,
) {
  const tools = diagnosticTools(provider, profile);
  const square = squares[randomInt(squares.length)];
  const token = 'example color chart ' + randomUUID();
  const instructions = {
    computer:
      'The computer is already running and attached. Call computer with action "screenshot".',
    coding_agent:
      'Read the solid color in the screenshot. Call coding_agent with only the lowercase color name as prompt.',
    web_search:
      'Call web_search with the public test phrase returned by coding_agent as the exact query.',
  };
  const messages: TranscriptMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'Start the test now.' }] },
  ];
  for (const [name, field, value] of [
    ['computer', 'action', 'screenshot'],
    ['coding_agent', 'prompt', square.color],
    ['web_search', 'query', token],
  ] as const) {
    if (!tools.some((t) => t.name === name)) throw Error();
    let trace: DebugTrace | undefined;
    let result: ModelResult;
    try {
      // Inherit the same first-turn output budget as real bot requests.
      result = await client({
        system:
          'Compatibility test with simulated tools and public sample data. Make exactly one tool call. ' +
          instructions[name],
        messages: structuredClone(messages),
        tools,
        onDiagnostic: (event) => {
          trace = debugTrace(event);
        },
      });
    } catch (error) {
      const issue =
        trace?.providerCode === 'context_length_exceeded'
          ? 'context_limit'
          : trace?.reason === 'invalid_tool_schema' ||
              trace?.providerCode === 'invalid_function_parameters'
            ? 'schema'
            : probeIssue(error);
      if (!issue) throw error;
      throw new ProbeError(issue, name, trace);
    }
    const calls = result.content.filter((b) => b.type === 'tool_use');
    const call = calls[0];
    if (calls.length !== 1 || !call.id || call.name !== name || call.input[field] !== value)
      throw new ProbeError(
        name === 'computer' ? 'tool' : name === 'coding_agent' ? 'image' : 'replay',
        name,
      );
    messages.push(
      { role: 'assistant', content: result.content, modelMessages: result.modelMessages },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: call.id,
            content:
              name === 'computer'
                ? [
                    {
                      type: 'image',
                      source: { type: 'base64', media_type: 'image/png', data: square.data },
                    },
                  ]
                : token,
          },
        ],
      },
    );
  }
}
export function probeProfile(upstream?: string): ExecutionProfile {
  return {
    version: 1,
    adapterVersion: 1,
    tools: 'shared-v1',
    coding: 'builtin-v1',
    search: 'brave-v1',
    qualificationId: '0'.repeat(64),
    ...(upstream ? { upstream } : {}),
  };
}
export async function probeModel(
  provider: 'gemini' | 'openrouter',
  model: string,
  headers: Record<string, string>,
  env: NodeJS.ProcessEnv,
  request?: typeof fetch,
) {
  const upstream = provider === 'openrouter' ? await toolRoute(model, headers, request) : undefined;
  const profile = probeProfile(upstream);
  const client = createModelClient({
    env,
    fetch: request,
    // Use the credential that passed discovery for every turn, even during rotation.
    credentials: { getHeaders: async () => headers, invalidate() {} },
    selection: { provider, model, executionProfile: profile },
  });
  await exerciseTools(client, provider, profile);
  return { probeVersion: 1, checkedModel: model, ...(upstream ? { upstream } : {}) };
}
