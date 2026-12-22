import { AsyncLocalStorage } from 'node:async_hooks';

type Stage =
  | 'credentials_start'
  | 'credentials_end'
  | 'request_start'
  | 'response_headers'
  | 'first_text';
type Provider = 'openai' | 'anthropic' | 'openrouter';
export type ModelTimingRecord = {
  event: 'model_timing';
  provider: Provider;
  taskId?: string;
  preparationMs?: number;
  credentialMs?: number;
  requestStartMs?: number;
  responseHeadersMs?: number;
  firstTextMs?: number;
  totalMs?: number;
};
type Observation = {
  mark: (stage: Stage) => void;
  finish: () => void;
};
const active = new AsyncLocalStorage<Observation>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// This state never enters model diagnostics, callbacks, payloads or guest RPCs.
// First-text timing includes SDK decoding but excludes the UI callback itself.
export function markModelTiming(stage: Stage): void {
  active.getStore()?.mark(stage);
}

export async function withModelTiming<T>(
  options: { enabled: boolean; provider: string; taskId?: string },
  run: () => Promise<T>,
  observer: {
    clock?: () => number;
    sink?: (record: ModelTimingRecord) => void;
  } = {},
): Promise<T> {
  const { provider } = options;
  if (!options.enabled) return run();
  // Narrow explicitly; an arbitrary provider string must never reach the log.
  if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'openrouter') return run();
  const clock = observer.clock ?? (() => performance.now());
  const sink =
    observer.sink ?? ((record: ModelTimingRecord) => console.info(JSON.stringify(record)));
  const now = () => {
    try {
      const value = clock();
      return Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const start = now();
  const stages: Partial<Record<Stage, number>> = {};
  const duration = (from: number | undefined, to: number | undefined) =>
    from === undefined || to === undefined || to < from
      ? undefined
      : Math.min(3_600_000, Math.round(to - from));
  const observation: Observation = {
    mark(stage) {
      if (stages[stage] === undefined) stages[stage] = now();
    },
    finish() {
      const record: ModelTimingRecord = {
        event: 'model_timing',
        provider,
        ...(options.taskId && uuid.test(options.taskId) ? { taskId: options.taskId } : {}),
        preparationMs: duration(start, stages.credentials_start),
        credentialMs: duration(stages.credentials_start, stages.credentials_end),
        requestStartMs: duration(start, stages.request_start),
        responseHeadersMs: duration(stages.request_start, stages.response_headers),
        firstTextMs: duration(stages.request_start, stages.first_text),
        totalMs: duration(start, now()),
      };
      try {
        sink(record);
      } catch {
        // Observation failure cannot change generation, accounting or recovery.
      }
    },
  };
  return active.run(observation, async () => {
    try {
      return await run();
    } finally {
      observation.finish();
    }
  });
}
