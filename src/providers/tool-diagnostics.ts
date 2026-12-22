import type { ExecutionProfile } from '../../shared/contracts/execution-profile.ts';
import { availableTools } from '../agent/tools.ts';
import {
  CORE_TOOL_IDS,
  providerSupportsCapability,
} from '../../shared/contracts/tool-capability.ts';
import { debugTrace, type DebugTrace } from '../../shared/contracts/debug-trace.ts';
import { deploymentModel } from './configuration.ts';
import { createModelClient } from './model.ts';

/** Derive every advertised tool from the production catalog, including connectors. */
export function diagnosticTools(provider?: string, executionProfile?: ExecutionProfile) {
  const state = {
    enabledTools: CORE_TOOL_IDS.filter(
      (id) => executionProfile || providerSupportsCapability(provider, id),
    ),
    ...(executionProfile
      ? {
          task: {
            id: 'diagnostic',
            modelConfiguration: {
              provider: provider ?? 'openai',
              model: 'diagnostic',
              protocolVersion: 1 as const,
              executionProfile,
            },
          },
        }
      : {}),
    connectorTools: [{}],
  };
  return [
    ...new Map(
      [
        ...availableTools(state),
        ...availableTools({ ...state, desktop: { status: 'ready', stopped: false } }),
      ].map((tool) => [tool.name, tool]),
    ).values(),
  ];
}

// Fixed fixture only: no bot, database, sandbox, connector calls, or tool executor.
// tool_choice=none also forbids provider-side tools such as native web search.
export async function verifyModelTools(options: Parameters<typeof createModelClient>[0] = {}) {
  const tools = diagnosticTools(
    options.selection?.provider ?? deploymentModel(options.env).provider,
    options.selection?.executionProfile,
  );
  let failure: DebugTrace | undefined;
  try {
    const result = await createModelClient(options)({
      system: 'This is a tool-schema compatibility check. Reply OK. Do not use tools.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK.' }] }],
      tools,
      toolChoice: 'none',
      onDiagnostic: (value) => {
        failure = debugTrace(value);
      },
    });
    return {
      ok:
        result.stop_reason === 'end_turn' &&
        result.content.some((item) => item.type === 'text' && item.text.trim()) &&
        !result.content.some((item) => item.type === 'tool_use'),
      toolCount: tools.length,
    };
  } catch {
    return { ok: false, toolCount: tools.length, ...(failure ? { failure } : {}) };
  }
}
