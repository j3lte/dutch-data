/** Answers whose body does not arrive whole: a route gives one of these where the connection breaks or hangs. */

const encoder = new TextEncoder();
const START = '{"a":';

/** What Bun says of a socket that the server closed, its advice to the programmer included. */
export const BUN_CLOSED = "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";

/** Sends a partial JSON body, then fails the stream the way a socket reset does. */
export function resetMidBody(message = "terminated", status = 200): Response {
  let pulls = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulls++ === 0) c.enqueue(encoder.encode(START));
        else c.error(new TypeError(message));
      },
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

/** Sends a partial body, then never another byte. Records whether it was cancelled. */
export function stalledBody(state: { cancelled: boolean } = { cancelled: false }, status = 200): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(START));
      },
      cancel() {
        state.cancelled = true;
      },
    }),
    { status },
  );
}
