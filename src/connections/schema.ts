import { record, parseJson } from '../../shared/contracts/validation.ts';
import type { JsonValue } from '../../shared/contracts/validation.ts';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { ConnectionError } from './http.ts';

const MAX_BYTES = 100_000;
const MAX_NODES = 5_000;
const MAX_DEPTH = 32;
const MAX_WORKERS = 4;
const MAX_QUEUED = 32;
const WORK_BUDGET_MS = 1_500;
const SCHEMA_VERSION = 'https://json-schema.org/draft/2020-12/schema';
const MAX_VALIDATED_SCHEMAS = 256;
// Retain only fingerprints of successful schema checks, never schemas or values.
// Discovery, redacted projection and repeat checks otherwise start a worker each
// time for the same schema. Value validation always runs in an isolated worker.
const validatedSchemas = new Set<string>();
type Payload = { mode: string; schema: JsonValue; value?: JsonValue };
const pending: {
  payload: Payload;
  resolve: (value: boolean) => void;
  reject: (error: Error) => void;
}[] = [];
let active = 0;
const error = (code = 'invalid_tools') =>
  new ConnectionError(
    code,
    code === 'schema_busy'
      ? 'Tool validation is busy. Try again when current requests finish.'
      : 'The tool schema or value could not be safely validated.',
  );

// Bound the input before structured cloning or compilation. Traversal also
// rejects getters/toJSON hooks, cycles and non-JSON values supplied by adapters.
function boundedJson(value: unknown, schema: boolean): JsonValue {
  const seen = new Set<unknown>(),
    stack: { value: unknown; depth: number; exit?: boolean }[] = [{ value, depth: 0 }];
  let nodes = 0,
    bytes = 0;
  while (stack.length) {
    const item = stack.pop()!,
      current = item.value;
    if (item.exit) {
      seen.delete(current);
      continue;
    }
    if (++nodes > MAX_NODES || item.depth > MAX_DEPTH) throw error();
    if (current === null || typeof current === 'boolean') continue;
    if (typeof current === 'string') {
      bytes += Buffer.byteLength(current);
      if (bytes > MAX_BYTES) throw error();
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw error();
      continue;
    }
    if (typeof current !== 'object') throw error();
    if (seen.has(current)) throw error();
    seen.add(current);
    stack.push({ value: current, depth: item.depth, exit: true });
    const proto: unknown = Object.getPrototypeOf(current);
    if (
      !(Array.isArray(current)
        ? proto === Array.prototype
        : proto === Object.prototype || proto === null)
    )
      throw error();
    if (Object.getOwnPropertySymbols(current).length) throw error();
    const names = Object.getOwnPropertyNames(current);
    if (names.length > MAX_NODES) throw error();
    if (
      Array.isArray(current) &&
      (current.length > MAX_NODES || names.length !== current.length + 1)
    )
      throw error();
    for (const key of names) {
      if (Array.isArray(current) && key === 'length') continue;
      if (
        Array.isArray(current) &&
        (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= current.length)
      )
        throw error();
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw error();
      bytes += Buffer.byteLength(key);
      if (bytes > MAX_BYTES) throw error();
      if (schema) {
        if (key === '$async') throw error();
        if (key === '$schema' && descriptor.value !== SCHEMA_VERSION) throw error();
        if (
          (key === '$ref' || key === '$dynamicRef') &&
          (typeof descriptor.value !== 'string' || !descriptor.value.startsWith('#'))
        )
          throw error();
      }
      stack.push({ value: descriptor.value, depth: item.depth + 1 });
    }
  }
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    throw error();
  }
  if (typeof json !== 'string' || Buffer.byteLength(json) > MAX_BYTES) throw error();
  return parseJson(json);
}

function pump() {
  while (active < MAX_WORKERS && pending.length) {
    const job = pending.shift()!;
    active++;
    let worker: Worker | undefined,
      timer: NodeJS.Timeout | undefined,
      settled = false;
    const finish = async (failure: ConnectionError | null, result?: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Keep the slot occupied until termination actually stops CPU work.
      if (worker) await worker.terminate().catch(() => {});
      active--;
      if (failure) job.reject(failure);
      else job.resolve(result!);
      pump();
    };
    try {
      worker = new Worker(new URL('./schema-worker.ts', import.meta.url), {
        workerData: job.payload,
        env: {},
        resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
      });
      // The worker and deadline remain referenced while callers await them.
      timer = setTimeout(() => {
        void finish(error());
      }, WORK_BUDGET_MS);
      worker.once('message', (value: unknown) => {
        const result = record(value);
        {
          if (!result || result.ok !== true || typeof result.valid !== 'boolean')
            void finish(error());
          else void finish(null, result.valid);
        }
      });
      worker.once('error', () => {
        void finish(error());
      });
      worker.once('exit', () => {
        if (!settled) void finish(error());
      });
    } catch {
      void finish(error());
    }
  }
}

async function run(mode: string, schema: unknown, value?: unknown): Promise<boolean> {
  if (!(
    typeof schema === 'boolean' ||
    (schema && typeof schema === 'object' && !Array.isArray(schema))
  ))
    throw error();
  const payload: Payload = { mode, schema: boundedJson(schema, true) };
  if (mode === 'value') payload.value = boundedJson(value, false);
  const fingerprint =
    mode === 'schema'
      ? createHash('sha256').update(JSON.stringify(payload.schema)).digest('hex')
      : undefined;
  if (fingerprint && validatedSchemas.has(fingerprint)) {
    validatedSchemas.delete(fingerprint);
    validatedSchemas.add(fingerprint);
    return true;
  }
  if (active >= MAX_WORKERS && pending.length >= MAX_QUEUED) throw error('schema_busy');
  const valid = await new Promise<boolean>((resolve, reject) => {
    pending.push({ payload, resolve, reject });
    pump();
  });
  if (fingerprint && valid) {
    validatedSchemas.add(fingerprint);
    if (validatedSchemas.size > MAX_VALIDATED_SCHEMAS) {
      const oldest = validatedSchemas.values().next().value;
      if (oldest !== undefined) validatedSchemas.delete(oldest);
    }
  }
  return valid;
}

export async function validateSchema(schema: unknown) {
  await run('schema', schema);
}
export async function validateValue(schema: unknown, value: unknown) {
  return run('value', schema, value);
}
