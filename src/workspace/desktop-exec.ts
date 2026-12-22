import { isRecord } from '../../shared/contracts/validation.ts';

type ExecEvent = { type: 'output'; data: string } | { type: 'exit'; exit_code: number };

type Options = {
  sessionId: string;
  sandboxId: string;
  readState: () => Promise<unknown>;
  output: (data: string) => Promise<void>;
};

/** A stopped sandbox can close SSE before the SDK receives an exit event. */
export async function consumeDesktopExec(stream: AsyncIterable<ExecEvent>, options: Options) {
  const iterator = stream[Symbol.asyncIterator]();
  try {
    while (true) {
      let next: IteratorResult<ExecEvent>;
      try {
        next = await iterator.next();
      } catch (error) {
        // Match the pinned SDK's incomplete-stream error only. Authorization,
        // explicit command errors and output-handler errors remain failures.
        if (
          error instanceof Error &&
          error.message === 'Sandbox exec stream ended without a terminal event.'
        ) {
          const state: unknown = await options.readState().catch(() => null);
          if (
            isRecord(state) &&
            state.id === options.sessionId &&
            state.sandboxId === options.sandboxId &&
            state.stopped === true
          )
            return { stopped: true as const };
        }
        throw error;
      }
      if (next.done) return { stopped: false as const, exitCode: undefined };
      const event = next.value;
      if (event.type === 'exit') return { stopped: false as const, exitCode: event.exit_code };
      await options.output(event.data);
    }
  } finally {
    await iterator.return?.();
  }
}
