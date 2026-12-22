import { Worker } from 'node:worker_threads';
import { record, isInteger } from '../../shared/contracts/validation.ts';

const MAX_ACTIVE = 2,
  MAX_QUEUED = 8;
type Job = {
  bytes: Uint8Array<ArrayBuffer>;
  resolve: (pages: number) => void;
  reject: (error: Error) => void;
};
const queue: Job[] = [];
let active = 0;
const failure = () =>
  new Error('Upload a readable, unencrypted PDF with 1–100 pages within processing limits');

function pump() {
  while (active < MAX_ACTIVE && queue.length) {
    const job = queue.shift()!;
    active++;
    let worker: Worker | undefined,
      timer: NodeJS.Timeout | undefined,
      settled = false;
    const finish = async (pages?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (worker) await worker.terminate().catch(() => {});
      active--;
      if (pages === undefined) job.reject(failure());
      else job.resolve(pages);
      pump();
    };
    try {
      worker = new Worker(new URL('./pdf-worker.ts', import.meta.url), {
        workerData: job.bytes,
        transferList: [job.bytes.buffer],
        env: {},
        resourceLimits: {
          maxOldGenerationSizeMb: 64,
          maxYoungGenerationSizeMb: 16,
          stackSizeMb: 2,
        },
      });
      timer = setTimeout(() => {
        void finish();
      }, 5000);
      worker.once('message', (value: unknown) => {
        const { pages } = record(value);
        void finish(isInteger(pages) && pages >= 1 && pages <= 100 ? pages : undefined);
      });
      worker.once('error', () => {
        void finish();
      });
      worker.once('exit', () => {
        void finish();
      });
    } catch {
      void finish();
    }
  }
}

/** One bounded parser for uploads, artifact reads and model-input accounting. */
export function pdfPages(bytes: Uint8Array): Promise<number> {
  if (bytes.byteLength > 4_000_000) return Promise.reject(failure());
  if (active >= MAX_ACTIVE && queue.length >= MAX_QUEUED)
    return Promise.reject(new Error('PDF processing is busy. Try again shortly.'));
  return new Promise((resolve, reject) => {
    queue.push({ bytes: Uint8Array.from(bytes), resolve, reject });
    pump();
  });
}
