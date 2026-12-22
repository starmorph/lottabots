import { setTimeout as sleep } from 'node:timers/promises';
import type {
  AgentOptions,
  AgentState,
  ModelCallbacks,
  TranscriptMessage,
} from '../../shared/contracts/model.ts';
import { ModelRequestError } from '../providers/model-failure.ts';

/** Retry only generation, before any returned local tool call can execute. */
export async function requestModelTurn({
  request,
  messages,
  state,
  getState,
  callbacks,
  onRetry,
  allowRetry,
  wait = sleep,
}: {
  request: AgentOptions['modelRequest'];
  messages: TranscriptMessage[];
  state: AgentState;
  getState: AgentOptions['getState'];
  callbacks: (attempt: number) => ModelCallbacks;
  onRetry: () => Promise<void>;
  allowRetry: boolean;
  wait?: (ms: number) => Promise<unknown>;
}) {
  const epoch = state.epoch;
  let maxOutputTokens: number | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      return await request(messages, state, { ...callbacks(attempt), maxOutputTokens });
    } catch (error) {
      if (!(error instanceof ModelRequestError) || !allowRetry || attempt >= 2) throw error;
      // Native web search is read-only and may recur within this bounded retry.
      // Every attempt is accounted for. Local commands/actions remain outside
      // this loop and cannot run until a complete response has been saved.
      if (error.kind === 'output_limit') {
        if (maxOutputTokens === 16384) throw error;
        maxOutputTokens = 16384;
      } else if (!(
        ['transport', 'timeout', 'stream', 'parse'].includes(error.kind) ||
        (error.kind === 'http' && [408, 429, 500, 502, 503, 504].includes(error.httpStatus ?? 0))
      ))
        throw error;
      await wait(250 * 2 ** attempt);
      const current = await getState();
      if (current.stopped || current.mode !== 'agent' || current.epoch !== epoch)
        throw new Error(
          'Task paused before retrying the model request. No further tools were run.',
        );
      state = current;
      await onRetry();
    }
  }
}
