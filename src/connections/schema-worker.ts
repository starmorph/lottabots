import { parentPort, workerData } from 'node:worker_threads';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { JsonSchema } from './types.ts';
const payload = workerData as { mode: string; schema: JsonSchema; value: unknown };

// No network loader, custom keywords, async validation or process credentials.
// A fresh validator per worker prevents foreign $id values sharing a registry.
try {
  const ajv = new Ajv2020({
    strict: false,
    allErrors: false,
    addUsedSchema: false,
    validateFormats: false,
    ownProperties: true,
  });
  const validate = ajv.compile(payload.schema);
  if ('$async' in validate && validate.$async) throw new Error();
  const valid = payload.mode === 'schema' ? true : validate(payload.value);
  parentPort!.postMessage({ ok: true, valid: valid === true });
} catch {
  // Never forward Ajv's messages, schemas, values or error paths.
  parentPort!.postMessage({ ok: false, valid: false });
}
