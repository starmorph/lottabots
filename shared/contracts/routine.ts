import type { Authorization } from './entities.ts';
import { isRecord } from './validation.ts';
export type RoutineFields = {
  trigger?: 'webhook';
  name: string;
  prompt: string;
  expression: string;
  timeZone: string;
  enabled: boolean;
  misfire: 'skip' | 'run_latest';
  artifactIds: string[];
};
export type Occurrence = { scheduledAt: string; localTime: string; timeZone: string };
export type Routine = RoutineFields & {
  id: string;
  botId: string;
  scheduleVersion: number;
  nextRunAt: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
  nextLocalTime?: string | null;
  authorization?: Authorization;
  configVersion?: string;
  approvedConfiguration?: Record<string, unknown>;
};
import { normalizeSchedule } from '../../src/routines/schedule.ts';

export const ROUTINE_FIELDS = [
  'trigger',
  'name',
  'prompt',
  'expression',
  'timeZone',
  'enabled',
  'misfire',
  'artifactIds',
];
export function normalizeRoutine(input: unknown, previous?: RoutineFields): RoutineFields {
  if (!isRecord(input) || Object.keys(input).some((key) => !ROUTINE_FIELDS.includes(key)))
    throw new Error('Invalid routine fields');
  const value: Record<string, unknown> = {
    enabled: true,
    misfire: 'skip',
    artifactIds: [],
    ...previous,
    ...input,
  };
  for (const [key, max] of [
    ['name', 100],
    ['prompt', 8000],
  ] as const)
    if (
      typeof value[key] !== 'string' ||
      !value[key].trim() ||
      value[key].length > max ||
      value[key].includes('\0')
    )
      throw new Error(`Routine ${key} is required (maximum ${max} characters)`);
  if (
    typeof value.enabled !== 'boolean' ||
    (value.misfire !== 'skip' && value.misfire !== 'run_latest')
  )
    throw new Error('Invalid routine policy');
  if (
    !Array.isArray(value.artifactIds) ||
    value.artifactIds.length > 8 ||
    !value.artifactIds.every((id: unknown): id is string => typeof id === 'string')
  )
    throw new Error('Attach up to 8 artifact IDs');
  if (value.trigger !== undefined && value.trigger !== 'webhook')
    throw new Error('Invalid routine trigger');
  if (value.trigger === 'webhook') {
    if (typeof value.timeZone !== 'string') throw new Error('Timezone is required');
    new Intl.DateTimeFormat('en', { timeZone: value.timeZone });
  }
  return {
    ...(value.trigger === 'webhook' ? { trigger: 'webhook' as const } : {}),
    name: (value.name as string).trim(),
    prompt: (value.prompt as string).trim(),
    ...(value.trigger === 'webhook'
      ? { expression: '', timeZone: String(value.timeZone) }
      : normalizeSchedule(value)),
    enabled: value.enabled,
    misfire: value.misfire,
    artifactIds: [...new Set(value.artifactIds)],
  };
}

export function publicRoutine(value: Routine, occurrences: Occurrence[] = []) {
  const {
    id,
    botId,
    name,
    prompt,
    expression,
    timeZone,
    enabled,
    scheduleVersion,
    nextRunAt,
    createdAt,
    updatedAt,
    misfire,
    artifactIds,
  } = value;
  return {
    ...(value.trigger ? { trigger: value.trigger } : {}),
    id,
    botId,
    name,
    prompt,
    expression,
    timeZone,
    enabled,
    scheduleVersion,
    nextRunAt,
    createdAt,
    updatedAt,
    misfire,
    artifactIds,
    occurrences,
  };
}
