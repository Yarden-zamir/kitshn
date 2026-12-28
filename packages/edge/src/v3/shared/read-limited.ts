/**
 * The bytes of a request body, or null when it passes `max`: read as a stream and stopped at the limit, so a chunked
 * body with no or a false `Content-Length` never fills the memory of the Worker.
 */
export async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** The same request with its body in memory, or null when that passes `max`. */
export async function limitedRequest(request: Request, max: number): Promise<Request | null> {
  const bytes = await readLimited(request.body, max);
  return bytes && new Request(request, { method: request.method, body: bytes });
}
