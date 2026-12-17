/** Bounded reads of a byte stream (HTTP request and response bodies). */

export interface Drained {
  /** Chunks in arrival order; with `over`, the last one is the chunk that crossed the limit. */
  chunks: Uint8Array[];
  /** Bytes in `chunks`. */
  size: number;
  /** More than `maxBytes` arrived: the rest of the stream was cancelled, never buffered. */
  over: boolean;
}

/**
 * Read `body` to its end, or until more than `maxBytes` have arrived (then the stream is cancelled). A failing read
 * rejects with the stream's own error, for the caller to wrap.
 */
export async function drain(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Drained> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { chunks, size, over: false };
    chunks.push(value);
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { chunks, size, over: true };
    }
  }
}
