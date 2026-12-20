/**
 * `dutch-data map get … --download <file>`: the file the tool linked to, streamed to disk. Only the CLI does this (a
 * tool call never returns the file); the URL is the one `mapGet` returned, fetched through `Upstream` under its size
 * cap, chunk by chunk, so the file is never held in memory. A failed or too large download leaves no file behind.
 */
import { closeSync, openSync, rmSync, writeSync } from "node:fs";
import { Effect, Exit } from "effect";
import { inputError, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { UpstreamSettings } from "../../core/http/settings.ts";

const SOURCE = "dutch-data";
const BREAKER = "cartomap";

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Write the whole chunk: `writeSync` may take less than asked. */
function writeAll(fd: number, chunk: Uint8Array): void {
  let at = 0;
  while (at < chunk.length) at += writeSync(fd, chunk, at);
}

const openFile = (file: string) =>
  Effect.acquireRelease(
    Effect.try({ try: () => openSync(file, "w"), catch: (e) => inputError(`cannot write ${file}: ${errorText(e)}`, "Give a file in a folder that exists and can be written.") }),
    (fd) => Effect.sync(() => closeSync(fd)),
  );

/** Stream `url` into `file`; the number of bytes written. */
export const downloadTo = Effect.fn("app.map.downloadTo")(function* (url: string, file: string) {
  const up = yield* Upstream;
  const maxBytes = (yield* UpstreamSettings).maxBytes;
  const spec = { source: SOURCE, url, breakerKey: BREAKER, maxBytes } as const;
  // set once the file is ours: a failed open must not remove a file that was already there
  let created = false;
  const scanned = Effect.gen(function* () {
    const fd = yield* openFile(file);
    created = true;
    const res = yield* up.request(spec);
    // a failing write stops the scan; the error is raised after it, since `push` must not throw
    let writeFailed: unknown;
    const done = yield* up.scan(res, spec, (chunk) => {
      try {
        writeAll(fd, chunk);
        return false;
      } catch (e) {
        writeFailed = e;
        return true;
      }
    });
    if (writeFailed !== undefined) return yield* inputError(`cannot write ${file}: ${errorText(writeFailed)}`);
    if (done.over) {
      return yield* new UpstreamError({ source: SOURCE, status: 200, url, reason: "refused", message: `${url} is larger than the ${maxBytes} byte limit` });
    }
    return done.bytes;
  });
  return yield* Effect.scoped(scanned).pipe(Effect.onExit((exit) => (created && Exit.isFailure(exit) ? Effect.sync(() => rmSync(file, { force: true })) : Effect.void)));
});
