import type { AgentOptions } from '../shared/contracts/model.ts';
import { assertModelMediaBudget } from './media.ts';
import { executeOpenAIComputer } from './providers/computer.ts';
import { runAgentLoop } from './agent/loop.ts';
export { trimImages } from './agent/history.ts';
export { claudeRequest, modelRequest } from './agent/model.ts';
export { buildSystemPrompt } from './agent/prompt.ts';
export { availableTools, computerReady, teamTools } from './agent/tools.ts';

export function runAgent(options: AgentOptions) {
  return runAgentLoop({
    ...options,
    validateMedia: assertModelMediaBudget,
    executeComputer: executeOpenAIComputer,
  });
}
