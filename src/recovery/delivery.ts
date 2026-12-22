import { setTimeout as sleep } from 'node:timers/promises';
import { WorkerRelayError } from '../worker-relay.ts';

/** Call only for reads or a versioned, atomic DB receipt. Never wrap execution. */
export async function deliverReceipt<T>(
  deliver: () => Promise<T>,
  wait: (ms: number) => Promise<unknown> = sleep,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await deliver();
    } catch (error) {
      const transient =
        error instanceof WorkerRelayError &&
        (error.kind !== 'http' || [408, 429, 502, 503, 504].includes(error.httpStatus ?? 0));
      if (!transient || attempt >= 2) throw error;
      await wait(250 * 2 ** attempt);
    }
  }
}
