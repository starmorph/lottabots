import { record } from '../shared/contracts/validation.ts';
import { isActivityTool } from '../shared/contracts/tool-activity.ts';

// Only lifecycle labels cross this boundary, never tool inputs or outputs.
export function activityMetadata(value: unknown = {}) {
  const input = record(value);
  if (
    typeof input.phase !== 'string' ||
    typeof input.state !== 'string' ||
    !['thinking', 'tool'].includes(input.phase) ||
    !['started', 'finished'].includes(input.state)
  )
    throw new Error('Invalid activity state');
  return {
    phase: input.phase,
    state: input.state,
    ...(input.phase === 'tool' && isActivityTool(input.tool) ? { tool: input.tool } : {}),
  };
}
