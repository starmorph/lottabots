import type {
  FileWorkerRequest,
  FileWorkerResult,
  ReadPageRequest,
  ReadPageResult,
  ReadDocumentRequest,
  ReadDocumentResult,
  CreateDocumentRequest,
  CreateDocumentResult,
} from './worker-contract.ts';
import { Worker } from 'node:worker_threads';
import { AsyncResource } from 'node:async_hooks';
export type FileWorkerOptions = {
  scope?: { tenantId: string; taskId: string };
  authorize?: () => Promise<unknown>;
};
const MAX_ACTIVE = 2,
  MAX_QUEUED = 8,
  MAX_TENANT = 4,
  MAX_TASK = 2;
type Job = {
  input: FileWorkerRequest;
  options: FileWorkerOptions;
  resolve: (result: FileWorkerResult) => void;
  reject: (error: Error) => void;
  deadline: number;
};
const queue: Job[] = [],
  admitted = new Set<Job>();
let active = 0;
// Admission happens inside runtime transactions. Processing and fresh authorization
// must not inherit an admitting transaction that may already have committed.
const poolContext = new AsyncResource('DocumentWorkerPool');
const busy = () => new Error('Document processing is busy. Try again shortly.');

function pump() {
  while (active < MAX_ACTIVE && queue.length) {
    const job = queue.shift()!;
    active++;
    poolContext.runInAsyncScope(() => {
      void run(job);
    });
  }
}
async function run(job: Job) {
  let worker: Worker | undefined,
    timer: NodeJS.Timeout | undefined,
    authorizationTimer: NodeJS.Timeout | undefined,
    checking = false,
    settled = false;
  const finish = async (result?: FileWorkerResult, error?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearInterval(authorizationTimer);
    // Hold the slot until the thread actually exits, including timeout/error paths.
    if (worker) await worker.terminate().catch(() => {});
    active--;
    admitted.delete(job);
    if (result === undefined) job.reject(error ?? new Error('Document processing failed'));
    else job.resolve(result);
    pump();
  };
  const remaining = job.deadline - Date.now();
  if (remaining <= 0) return finish(undefined, busy());
  timer = setTimeout(() => {
    void finish(undefined, new Error('Document processing exceeded its time limit'));
  }, remaining);
  try {
    await job.options.authorize?.();
    if (settled) return;
    worker = new Worker(new URL('./worker.ts', import.meta.url), {
      workerData: job.input,
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32 },
    });
    worker.once('message', (result: FileWorkerResult | { error: string }) => {
      void finish(
        'error' in result ? undefined : result,
        'error' in result ? new Error(result.error) : undefined,
      );
    });
    worker.once('error', () => {
      void finish();
    });
    worker.once('exit', () => {
      void finish();
    });
    if (job.options.authorize)
      authorizationTimer = setInterval(() => {
        if (checking || settled) return;
        checking = true;
        void job.options.authorize!()
          .catch(() => finish(undefined, new Error('Document authorization changed')))
          .finally(() => {
            checking = false;
          });
      }, 1000);
  } catch {
    await finish();
  }
}
export function fileWorker(
  input: ReadPageRequest,
  options?: FileWorkerOptions,
): Promise<ReadPageResult>;
export function fileWorker(
  input: ReadDocumentRequest,
  options?: FileWorkerOptions,
): Promise<ReadDocumentResult>;
export function fileWorker(
  input: CreateDocumentRequest,
  options?: FileWorkerOptions,
): Promise<CreateDocumentResult>;
export function fileWorker(
  input: FileWorkerRequest,
  options?: FileWorkerOptions,
): Promise<FileWorkerResult>;
export function fileWorker(
  input: FileWorkerRequest,
  options: FileWorkerOptions = {},
): Promise<FileWorkerResult> {
  const scope = options.scope;
  if (
    (active >= MAX_ACTIVE && queue.length >= MAX_QUEUED) ||
    (scope &&
      ([...admitted].filter((job) => job.options.scope?.tenantId === scope.tenantId).length >=
        MAX_TENANT ||
        [...admitted].filter(
          (job) =>
            job.options.scope?.tenantId === scope.tenantId &&
            job.options.scope.taskId === scope.taskId,
        ).length >= MAX_TASK))
  )
    return Promise.reject(busy());
  return new Promise((resolve, reject) => {
    // Bound queue retention as well as worker runtime. Callers cannot mutate queued input.
    const job: Job = {
      input: structuredClone(input),
      options,
      resolve,
      reject,
      deadline: Date.now() + 15_000,
    };
    admitted.add(job);
    queue.push(job);
    pump();
  });
}
