import { taskModel } from '../providers/configuration.ts';
import type {
  AgentState,
  ModelCallbacks,
  TranscriptMessage,
} from '../../shared/contracts/model.ts';
import { createModelClient } from '../providers/model.ts';
import { ModelRequestError } from '../providers/model-failure.ts';
import { buildSystemPrompt } from './prompt.ts';
import { availableTools } from './tools.ts';
const clients = new Map<string, ReturnType<typeof createModelClient>>();
export async function modelRequest(
  messages: TranscriptMessage[],
  state: AgentState = {},
  { onTextDelta, onUsage, onDiagnostic, onToolActivity, maxOutputTokens }: ModelCallbacks = {},
) {
  const selection = state.task ? taskModel(state.task) : undefined;
  const key = JSON.stringify(selection ?? null);
  let modelClient = clients.get(key);
  if (!modelClient) {
    try {
      modelClient = createModelClient({ selection });
    } catch {
      throw new ModelRequestError('configuration', { provider: selection?.provider });
    }
    if (clients.size >= 64) clients.delete(clients.keys().next().value!);
    clients.set(key, modelClient);
  }
  return modelClient({
    taskId: state.taskId || state.task?.id,
    system: buildSystemPrompt(state),
    tools: availableTools(state),
    messages,
    onTextDelta,
    onUsage,
    onDiagnostic,
    onToolActivity,
    maxOutputTokens,
  });
}

// Compatibility for existing callers; task snapshots select the provider and model.
export const claudeRequest = modelRequest;
