/**
 * CSV downloads, streamed: delimiter sniffed from the header, quoted fields and quoted newlines handled, every
 * row fed straight into the client-side engine (filters/groups applied while reading, nothing kept that the answer
 * doesn't need). Reading stops as soon as the answer is known (no group/order/count: the first offset+limit matches)
 * or at MAX_CSV_BYTES. URLs come from callers or catalog records: public-only.
 */
import { Effect } from "effect";
import { fromPure, inputError, ToolInputError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { open, requestSpec } from "./http.ts";
import { createSink, notesOf, type Result, type Row, type Sink, type Spec } from "./spec.ts";

/** Stop reading after this many characters: tools are not for bulk downloads. */
export const MAX_CSV_BYTES = 50 * 1024 * 1024;
export const CSV_TIMEOUT_MS = 120_000;
/** Content types that are certainly not CSV (landing pages, archives, spreadsheets, documents). */
const NOT_CSV = /html|zip|pdf|openxmlformats|spreadsheetml|msword|json|xml|geopackage|image\//i;
const DELIMITERS = [";", ",", "\t", "|"];

/** Split one logical CSV line (RFC 4180 quoting: "" inside quotes is a quote). Slices, no per-character concat. */
export function splitCsvLine(line: string, d: string): string[] {
  const out: string[] = [];
  const n = line.length;
  let i = 0;
  for (;;) {
    if (line.charCodeAt(i) === 34 /* " */) {
      const parts: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j <= n) {
        const q = line.indexOf('"', j);
        if (q < 0) {
          parts.push(line.slice(j));
          j = n;
          break;
        }
        if (line.charCodeAt(q + 1) === 34) {
          parts.push(line.slice(j, q + 1));
          j = q + 2;
          continue;
        }
        parts.push(line.slice(j, q));
        j = q + 1;
        closed = true;
        break;
      }
      const next = closed ? line.indexOf(d, j) : -1;
      // text between a closing quote and the delimiter is kept (lenient, as before)
      parts.push(closed ? (next < 0 ? line.slice(j) : line.slice(j, next)) : "");
      out.push(parts.join(""));
      if (next < 0) return out;
      i = next + 1;
    } else {
      const next = line.indexOf(d, i);
      if (next < 0) {
        out.push(line.slice(i));
        return out;
      }
      out.push(line.slice(i, next));
      i = next + 1;
    }
  }
}

/** The candidate delimiter that splits the header into the most columns (comma on a tie). */
export function sniffDelimiter(header: string): string {
  let best = ",";
  let bestN = header.split(best).length;
  for (const d of DELIMITERS) {
    const n = header.split(d).length;
    if (n > bestN) {
      best = d;
      bestN = n;
    }
  }
  return best;
}

function quoteCount(s: string): number {
  let n = 0;
  for (let i = s.indexOf('"'); i >= 0; i = s.indexOf('"', i + 1)) n++;
  return n;
}

/**
 * Logical lines from a stream of text chunks. A line with an odd number of quotes continues on the next physical
 * line (quoted newline). Each chunk is scanned once and the remainder sliced once: linear in the input.
 */
export function createLineSplitter(onLine: (line: string) => boolean): { push(chunk: string): boolean; end(): void } {
  let buf = "";
  const pending: string[] = [];
  let odd = false;
  function physical(raw: string): boolean {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const q = quoteCount(line) % 2 === 1;
    if (pending.length || q) {
      pending.push(line);
      if (q) odd = !odd;
      if (odd) return false;
      const joined = pending.join("\n");
      pending.length = 0;
      return onLine(joined);
    }
    return onLine(line);
  }
  return {
    push(chunk: string): boolean {
      const scanFrom = buf.length;
      buf += chunk;
      let start = 0;
      let i = buf.indexOf("\n", scanFrom);
      while (i >= 0) {
        if (physical(buf.slice(start, i))) {
          buf = "";
          return true;
        }
        start = i + 1;
        i = buf.indexOf("\n", start);
      }
      buf = start ? buf.slice(start) : buf;
      return false;
    },
    end(): void {
      if (buf) physical(buf);
      if (pending.length) onLine(pending.join("\n"));
      buf = "";
      pending.length = 0;
    },
  };
}

/** A streamed CSV read: bytes in, rows into the sink, stopping when the sink has its answer or at MAX_CSV_BYTES. */
interface CsvReader {
  push(chunk: Uint8Array): boolean;
  end(): void;
  /** Stopped at MAX_CSV_BYTES. */
  tooBig: boolean;
  /** What the sink threw (an unknown field): `push` must not throw, so it stops and keeps the error here. */
  error?: unknown;
}

function csvReader(sink: Sink): CsvReader {
  let header: string[] | undefined;
  let d = ",";
  let chars = 0;
  const decoder = new TextDecoder("utf-8");
  const lines = createLineSplitter((line) => {
    if (!line.trim()) return false;
    if (!header) {
      const h = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
      d = sniffDelimiter(h);
      header = splitCsvLine(h, d).map((x) => x.trim());
      return false;
    }
    const cells = splitCsvLine(line, d);
    const row: Row = {};
    for (let i = 0; i < header.length; i++) row[header[i] as string] = cells[i]?.trim() ?? null;
    return sink.add(row);
  });
  const r: CsvReader = {
    tooBig: false,
    push(chunk) {
      const text = decoder.decode(chunk, { stream: true });
      chars += text.length;
      try {
        if (lines.push(text)) return true;
      } catch (e) {
        r.error = e;
        return true;
      }
      r.tooBig = chars > MAX_CSV_BYTES;
      return r.tooBig;
    },
    end() {
      lines.push(decoder.decode());
      lines.end();
    },
  };
  return r;
}

/** A sink error (unknown field) as the call's failure; anything else thrown is a defect. */
function sinkFailure(e: unknown): Effect.Effect<never, ToolInputError> {
  return e instanceof ToolInputError ? Effect.fail(e) : Effect.die(e);
}

export function csv(url: string, s: Spec): Effect.Effect<Result, ToolFailure, Upstream> {
  return Effect.scoped(
    Effect.gen(function* () {
      const upstream = yield* Upstream;
      const spec = requestSpec(url, { timeoutMs: CSV_TIMEOUT_MS, retries: 1 });
      const res = yield* open(spec);
      const ct = res.headers["content-type"] ?? "";
      if (NOT_CSV.test(ct))
        return yield* inputError(`not a CSV file but ${ct}: ${url}`, "Pick a CSV resource with `resource` (see overheid_dataset), or another access type.");
      const sink = createSink(s, s.filters);
      const reader = csvReader(sink);
      const scanned = yield* upstream.scan(res, spec, (chunk) => reader.push(chunk));
      if (reader.error !== undefined) return yield* sinkFailure(reader.error);
      const partial = scanned.stopped || scanned.over;
      if (!partial) yield* fromPure(() => reader.end());
      const tooBig = reader.tooBig || scanned.over;
      const { rijen, totaal } = sink.result();
      const notes = tooBig ? [`gestopt na ${MAX_CSV_BYTES / 1048576} MB; resultaten onvolledig`] : [];
      return {
        request: url,
        ...(partial ? {} : { totaal }),
        rijen: s.count && !s.group ? [] : rijen,
        ...notesOf(notes),
      };
    }),
  );
}

export function csvSchema(url: string): Effect.Effect<Row, ToolFailure, Upstream> {
  return Effect.map(csv(url, { filters: [], limit: 3 }), (r) => {
    const first = r.rijen[0] ?? {};
    return { velden: Object.keys(first).map((k) => ({ veld: k, voorbeeld: first[k] ?? null })) };
  });
}
