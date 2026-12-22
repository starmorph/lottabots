import { agentState } from './agent-values.ts';
import type { AgentState } from './model.ts';
import { isRecord } from './validation.ts';

export type AgentBootstrap = { version: 1; state: AgentState };

export function agentBootstrapRequested(version: unknown): boolean {
  if (version === undefined) return false;
  if (version !== 1) throw new Error('Unsupported agent bootstrap version');
  return true;
}

/** Absence supports older coordinators; an advertised malformed response never
 * authorizes a second workspace request or a repeated claim. */
export function parseAgentBootstrap(claim: unknown): AgentBootstrap | undefined {
  if (!isRecord(claim)) throw new Error('Invalid agent claim response');
  if (claim.agentBootstrap === undefined) return undefined;
  const value = claim.agentBootstrap;
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    Object.keys(value).some((key) => key !== 'version' && key !== 'state')
  )
    throw new Error('Invalid agent bootstrap response');
  return { version: 1, state: agentState(value.state) };
}
