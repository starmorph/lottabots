export class ResponseLimitError extends Error {}

/** Bound actual bytes, including when a remote service omits Content-Length or
 * the transport decompresses the response. Never put response text in errors. */
export async function readBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) throw new ResponseLimitError('Response too large');
      if (value.byteLength) chunks.push(value);
    }
  } catch (error) {
    // A tee (Response.clone) may wait for its other branch before settling cancellation.
    void reader.cancel().catch(() => {});
    if (error instanceof ResponseLimitError) throw error;
    throw new Error('Response body could not be read');
  } finally {
    reader.releaseLock();
  }
}

export async function readResponseJson(response: Response, maxBytes: number): Promise<unknown> {
  const bytes = await readBytes(response, maxBytes);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid JSON response');
  }
}
