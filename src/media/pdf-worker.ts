import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { record } from '../../shared/contracts/validation.ts';

// pdf-lib 1.17.1 routes all five supported stream decoders through this
// allocator. Install the budget inside this disposable isolate before parsing.
// V8's heap limit alone does not bound Uint8Array backing stores.
const require = createRequire(import.meta.url);
const decoder = record(require('pdf-lib/cjs/core/streams/DecodeStream.js') as unknown).default;
if (typeof decoder !== 'function') throw new Error('Unsupported PDF decoder');
const prototype = record(Reflect.get(decoder, 'prototype'));
if (typeof prototype.ensureBuffer !== 'function') throw new Error('Unsupported PDF allocator');
let allocated = 0;
Object.defineProperty(prototype, 'ensureBuffer', {
  value(this: unknown, requested: unknown) {
    const stream = record(this),
      buffer = stream.buffer;
    if (
      !(buffer instanceof Uint8Array) ||
      typeof requested !== 'number' ||
      !Number.isSafeInteger(requested) ||
      requested < 0 ||
      requested > 8_000_000
    )
      throw new Error('PDF expansion limit exceeded');
    if (requested <= buffer.byteLength) return buffer;
    let size = 512;
    while (size < requested) size *= 2;
    allocated += size;
    if (allocated > 32_000_000) throw new Error('PDF expansion limit exceeded');
    const next = new Uint8Array(size);
    next.set(buffer);
    stream.buffer = next;
    return next;
  },
});
try {
  const input: unknown = workerData;
  if (!(input instanceof Uint8Array) || input.byteLength > 4_000_000)
    throw new Error('Invalid PDF input');
  const { PDFDocument } = await import('pdf-lib');
  const document = await PDFDocument.load(input, {
    updateMetadata: false,
    throwOnInvalidObject: true,
  });
  const pages = document.getPageCount();
  if (document.isEncrypted || pages < 1 || pages > 100) throw new Error('PDF page limit');
  parentPort?.postMessage({ pages });
} catch {
  parentPort?.postMessage({ error: true });
}
