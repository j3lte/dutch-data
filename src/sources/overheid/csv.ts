/**
 * CSV downloads, streamed: delimiter sniffed from the header, quoted fields and quoted newlines handled, every
 * row fed straight into the client-side engine (filters/groups applied while reading, nothing kept that the answer
 * doesn't need). Reading stops as soon as the answer is known (no group/order/count: the first offset+limit matches)
 * or at MAX_CSV_BYTES. URLs come from callers or catalog records: public-only.
 */
import { Effect, type Scope } from "effect";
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

/**
 * A quoted field that never closes may not hold more than this many characters: the splitter stops and the
 * result says so, rather than buffering up to MAX_CSV_BYTES in one "line".
 */
export const MAX_LINE = 4 * 1024 * 1024;
const QUOTE = 34;
const BOM = 0xfeff;
/** A CR or LF. Shared: `lastIndex` is set before every use and never kept across calls. */
const CR_OR_LF = /[\r\n]/g;

/** Index of the next line end at or after `from`, or -1. `lfOnly`: the chunk holds no CR. */
function findLineEnd(chunk: string, from: number, lfOnly: boolean): number {
  if (lfOnly) return chunk.indexOf("\n", from);
  CR_OR_LF.lastIndex = from;
  const m = CR_OR_LF.exec(chunk);
  return m ? m.index : -1;
}

/** 2 for a CRLF at `at`, else 1. */
function lineEndLength(chunk: string, at: number): number {
  return chunk.charCodeAt(at) === 13 && chunk.charCodeAt(at + 1) === 10 ? 2 : 1;
}
const ANY_DELIMITER = DELIMITERS.join("");

/**
 * Quote state after one physical line. A quote opens a quoted field only at field start (line start or right after
 * a delimiter): `5" pijp` is plain text. Inside quotes `""` is an escaped quote and a single quote closes. `delims`
 * holds every delimiter that may precede a field start (all candidates while the header's delimiter is unknown).
 */
function scanQuotes(line: string, delims: string, inQuotes: boolean): boolean {
  let open = inQuotes;
  for (let q = line.indexOf('"'); q >= 0; q = line.indexOf('"', q + 1)) {
    if (open) {
      if (line.charCodeAt(q + 1) === QUOTE) q++;
      else open = false;
    } else if (q === 0 || (q === 1 && line.charCodeAt(0) === BOM) || delims.includes(line.charAt(q - 1))) open = true;
  }
  return open;
}

/**
 * Logical lines from a stream of text chunks. `\r`, `\n` and `\r\n` end a physical line (a bare `\r` in an
 * unquoted field also ends the row); one that ends inside a quoted field continues on the next physical line
 * (quoted newline, joined with `\n`). Linear in the input: line ends are searched in the new chunk only, and the
 * unfinished tail is kept as pieces that are joined once per completed line (string `+=` plus `indexOf` flattens
 * the whole buffer each time on node: quadratic).
 * `delimiter` returns the sniffed delimiter, or undefined while the header is still being read.
 * A quoted field that stays open past MAX_LINE stops the splitter (`push` returns true) and sets `unterminated`;
 * the open row is dropped.
 */
export function createLineSplitter(
  onLine: (line: string) => boolean,
  delimiter: () => string | undefined = () => undefined,
): { push(chunk: string): boolean; end(): void; readonly unterminated: boolean } {
  /** Unfinished physical line, as pieces. */
  const tail: string[] = [];
  let tailChars = 0;
  /** Physical lines of a row that is still inside a quoted field. */
  const pending: string[] = [];
  let pendingChars = 0;
  let open = false;
  let unterminated = false;
  /** The last chunk ended in `\r`: a `\n` right at the start of the next one belongs to it. */
  let skipLF = false;
  function physical(line: string): boolean {
    open = scanQuotes(line, delimiter() ?? ANY_DELIMITER, open);
    if (!pending.length && !open) return onLine(line);
    pending.push(line);
    pendingChars += line.length + 1;
    if (open) return false;
    const joined = pending.join("\n");
    pending.length = 0;
    pendingChars = 0;
    return onLine(joined);
  }
  function reset(): void {
    tail.length = 0;
    tailChars = 0;
    pending.length = 0;
    pendingChars = 0;
  }
  /** The unfinished line plus the text that completes it; empties the tail. */
  function takeTail(head: string): string {
    if (!tail.length) return head;
    tail.push(head);
    const line = tail.join("");
    tail.length = 0;
    tailChars = 0;
    return line;
  }
  function tooLong(): boolean {
    if (!open || pendingChars + tailChars <= MAX_LINE) return false;
    unterminated = true;
    reset();
    return true;
  }
  return {
    get unterminated() {
      return unterminated;
    },
    push(chunk: string): boolean {
      if (unterminated) return true;
      if (!chunk) return false;
      let start = 0;
      if (skipLF) {
        skipLF = false;
        if (chunk.charCodeAt(0) === 10) start = 1;
      }
      // no CR in the chunk (the common case): plain indexOf("\n") is the fastest way to find line ends
      const lfOnly = chunk.indexOf("\r") < 0;
      for (let at = findLineEnd(chunk, start, lfOnly); at >= 0; at = findLineEnd(chunk, start, lfOnly)) {
        const line = takeTail(chunk.slice(start, at));
        const len = lineEndLength(chunk, at);
        start = at + len;
        // a lone CR at the very end of the chunk: an LF at the start of the next chunk belongs to it
        if (len === 1 && start === chunk.length && chunk.charCodeAt(at) === 13) skipLF = true;
        if (physical(line)) {
          reset();
          return true;
        }
        if (open && pendingChars > MAX_LINE) return tooLong();
      }
      if (start < chunk.length) {
        tail.push(start ? chunk.slice(start) : chunk);
        tailChars += chunk.length - start;
      }
      return tooLong();
    },
    end(): void {
      if (!unterminated) {
        if (tail.length) physical(tail.join(""));
        if (pending.length) onLine(pending.join("\n"));
      }
      reset();
    },
  };
}

/** A streamed CSV read: bytes in, rows into the sink, stopping when the sink has its answer or at MAX_CSV_BYTES. */
interface CsvReader {
  push(chunk: Uint8Array): boolean;
  end(): void;
  /** Stopped at MAX_CSV_BYTES. */
  tooBig: boolean;
  /** Stopped at a quoted field that never closed (MAX_LINE). */
  readonly unterminated: boolean;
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
      const h = line.charCodeAt(0) === BOM ? line.slice(1) : line;
      d = sniffDelimiter(h);
      header = splitCsvLine(h, d).map((x) => x.trim());
      return false;
    }
    const cells = splitCsvLine(line, d);
    const row: Row = {};
    for (let i = 0; i < header.length; i++) row[header[i] as string] = cells[i]?.trim() ?? null;
    return sink.add(row);
  }, () => (header ? d : undefined));
  const r: CsvReader = {
    tooBig: false,
    get unterminated() {
      return lines.unterminated;
    },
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

export const csv = Effect.fn("overheid.csv")(
  function* (url: string, s: Spec): Effect.fn.Return<Result, ToolFailure, Upstream | Scope.Scope> {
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
    const partial = scanned.stopped || scanned.over || reader.unterminated;
    if (!partial) yield* fromPure(() => reader.end());
    const tooBig = reader.tooBig || scanned.over;
    const { rijen, totaal } = sink.result();
    const notes = tooBig ? [`gestopt na ${MAX_CSV_BYTES / 1048576} MB; resultaten onvolledig`] : [];
    if (reader.unterminated)
      notes.push(`geen afsluitend aanhalingsteken binnen ${MAX_LINE / 1048576} MB: rijen daarna zijn niet gelezen; resultaten onvolledig`);
    return {
      request: url,
      ...(partial ? {} : { totaal }),
      rijen: s.count && !s.group ? [] : rijen,
      ...notesOf(notes),
    };
  },
  Effect.scoped,
);

export function csvSchema(url: string): Effect.Effect<Row, ToolFailure, Upstream> {
  return Effect.map(csv(url, { filters: [], limit: 3 }), (r) => {
    const first = r.rijen[0] ?? {};
    return { velden: Object.keys(first).map((k) => ({ veld: k, voorbeeld: first[k] ?? null })) };
  });
}
