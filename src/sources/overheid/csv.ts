/**
 * CSV downloads, streamed: delimiter sniffed from the header, quoted fields and quoted newlines handled, every
 * row fed straight into the client-side engine (filters/groups applied while reading, nothing kept that the answer
 * doesn't need). Reading stops as soon as the answer is known (no group/order/count: the first offset+limit matches)
 * or at MAX_CSV_BYTES. Government files are often windows-1252, mostly undeclared. URLs come from callers or catalog
 * records: public-only.
 */
import { Effect, type Scope } from "effect";
import { fromPure, inputError, ToolInputError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { splitCsvLine } from "../../lib/csv.ts";
import { setKey } from "../../lib/keys.ts";
import { open, requestSpec } from "./http.ts";
import { createSink, groupBy, notesOf, type Result, type Row, type Sink, type Spec } from "./spec.ts";

export { splitCsvLine };

/** Stop reading after this many characters: tools are not for bulk downloads. */
export const MAX_CSV_BYTES = 50 * 1024 * 1024;
export const CSV_TIMEOUT_MS = 120_000;
/** Content types that are certainly not CSV (landing pages, archives, spreadsheets, documents). */
const NOT_CSV = /html|zip|pdf|openxmlformats|spreadsheetml|msword|json|xml|geopackage|image\//i;
const DELIMITERS = [";", ",", "\t", "|"];

/**
 * A header with more columns than this is refused. It is what a spreadsheet holds; the widest header in a sample of
 * the catalog (about 50 files, 2026-12) had 88 columns.
 */
export const MAX_COLUMNS = 16_384;
/**
 * Empty fields that short rows may be filled up with, in the whole file. A complete row has a separator per column, so
 * it never holds more fields than characters; a row shorter than the header does. Past this, reading stops. Twice the
 * largest file, so that most narrow files with short rows are read whole.
 */
export const MAX_MISSING_FIELDS = 2 * MAX_CSV_BYTES;

function separators(line: string, d: string): number {
  let n = 0;
  for (let at = line.indexOf(d); at >= 0; at = line.indexOf(d, at + 1)) n++;
  return n;
}

/** The candidate delimiter that splits the header into the most columns (comma on a tie). */
export function sniffDelimiter(header: string): string {
  let best = ",";
  let bestN = separators(header, best);
  for (const d of DELIMITERS) {
    const n = separators(header, d);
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

/** Bytes of a stream → text; `end` gives what was still held. */
interface Decoder {
  decode(chunk: Uint8Array): string;
  end(): string;
}

const UTF8 = /^utf-?8$/i;
const CHARSET = /charset\s*=\s*"?([^\s;"]+)/i;

function declared(contentType: string): Decoder | undefined {
  const label = CHARSET.exec(contentType)?.[1];
  // "utf-8" is often a server default over a windows-1252 file: sniffing keeps real UTF-8 as it is
  if (!label || UTF8.test(label)) return undefined;
  try {
    return streamed(new TextDecoder(label as ConstructorParameters<typeof TextDecoder>[0]));
  } catch {
    return undefined; // a label no decoder knows: sniff instead
  }
}

function streamed(d: TextDecoder): Decoder {
  return { decode: (chunk) => d.decode(chunk, { stream: true }), end: () => d.decode() };
}

/** Byte order marks, which say more than a Content-Type does. */
const BOMS = [
  { mark: [0xef, 0xbb, 0xbf], label: "utf-8" },
  { mark: [0xff, 0xfe], label: "utf-16le" },
  { mark: [0xfe, 0xff], label: "utf-16be" },
];

function bomDecoder(b: Uint8Array): Decoder | undefined {
  const bom = BOMS.find((x) => x.mark.every((byte, i) => b[i] === byte));
  return bom ? streamed(new TextDecoder(bom.label as ConstructorParameters<typeof TextDecoder>[0])) : undefined;
}

/**
 * What the non-ASCII bytes (from `at`) say: windows-1252 only when the sequences that are no UTF-8 outnumber the
 * UTF-8 characters, so one broken byte does not decide. Undefined when they are only the start of a character.
 */
function sniff(b: Uint8Array, at: number): "utf-8" | "windows-1252" | undefined {
  let valid = 0;
  let invalid = 0;
  for (const c of new TextDecoder("utf-8").decode(b.subarray(at), { stream: true })) {
    if (c === "\ufffd") invalid++;
    else if (c > "\u007f") valid++;
  }
  if (!valid && !invalid) return undefined;
  return invalid > valid ? "windows-1252" : "utf-8";
}

/**
 * UTF-8 or windows-1252, decided at the first non-ASCII bytes (ASCII reads the same in both, and a government file
 * may be ASCII for megabytes). A character cut at a chunk end is held until the next chunk tells.
 */
function sniffingDecoder(): Decoder {
  let chosen: Decoder | undefined;
  let held = new Uint8Array(0);
  const ascii = new TextDecoder("utf-8");
  function undecided(chunk: Uint8Array): string {
    const b = held.length ? Buffer.concat([held, chunk]) : chunk;
    held = new Uint8Array(0);
    const at = b.findIndex((x) => x >= 0x80);
    if (at < 0) return ascii.decode(b);
    const label = sniff(b, at);
    if (!label) {
      held = new Uint8Array(b.subarray(at));
      return ascii.decode(b.subarray(0, at));
    }
    chosen = streamed(new TextDecoder(label));
    return chosen.decode(b);
  }
  return {
    decode: (chunk) => (chosen ? chosen.decode(chunk) : undecided(chunk)),
    // bytes still held never made a UTF-8 character
    end: () => (chosen ? chosen.end() : new TextDecoder("windows-1252").decode(held)),
  };
}

/** A byte order mark's encoding, else the declared charset, else sniffed. Waits for the three bytes a mark can take. */
function csvDecoder(contentType: string): Decoder {
  let chosen: Decoder | undefined;
  let held = new Uint8Array(0);
  function choose(b: Uint8Array): Decoder {
    chosen = bomDecoder(b) ?? declared(contentType) ?? sniffingDecoder();
    return chosen;
  }
  return {
    decode(chunk) {
      if (chosen) return chosen.decode(chunk);
      const b = held.length ? Buffer.concat([held, chunk]) : chunk;
      if (b.length < 3) {
        held = new Uint8Array(b);
        return "";
      }
      held = new Uint8Array(0);
      return choose(b).decode(b);
    },
    end() {
      if (chosen) return chosen.end();
      const d = choose(held);
      return d.decode(held) + d.end();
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
  /** Stopped at `maxMissing`. */
  ragged: boolean;
  /** What the sink threw (an unknown field) or the header's refusal: `push` must not throw, so it stops and keeps the error here. */
  error?: unknown;
}

function readHeader(line: string, d: string): string[] {
  const header = splitCsvLine(line, d, MAX_COLUMNS + 1);
  if (header.length > MAX_COLUMNS)
    throw inputError(`the first line of this file has more than ${MAX_COLUMNS} columns`, "This is no table that can be queried here. Pick another resource or access type of the dataset (see overheid_dataset).");
  return header.map((x) => x.trim());
}

function csvReader(sink: Sink, decoder: Decoder, maxMissing: number): CsvReader {
  let header: string[] | undefined;
  /** The header has a `__proto__` column. */
  let odd = false;
  let d = ",";
  let chars = 0;
  let missing = 0;
  const lines = createLineSplitter((line) => {
    if (!line.trim()) return false;
    if (!header) {
      const h = line.charCodeAt(0) === BOM ? line.slice(1) : line;
      d = sniffDelimiter(h);
      header = readHeader(h, d);
      odd = header.includes("__proto__");
      return false;
    }
    const cells = splitCsvLine(line, d);
    missing += Math.max(0, header.length - cells.length);
    if (missing > maxMissing) {
      r.ragged = true;
      return true;
    }
    const row: Row = {};
    // two loops: a choice per cell makes a large file a quarter slower on bun (300 000 rows of 20 columns, 2026-12-27)
    if (odd) for (let i = 0; i < header.length; i++) setKey(row, header[i] as string, cells[i]?.trim() ?? null);
    else for (let i = 0; i < header.length; i++) row[header[i] as string] = cells[i]?.trim() ?? null;
    return sink.add(row);
  }, () => (header ? d : undefined));
  const r: CsvReader = {
    tooBig: false,
    ragged: false,
    get unterminated() {
      return lines.unterminated;
    },
    push(chunk) {
      const text = decoder.decode(chunk);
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
      lines.push(decoder.end());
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
  function* (url: string, s: Spec, maxMissing = MAX_MISSING_FIELDS): Effect.fn.Return<Result, ToolFailure, Upstream | Scope.Scope> {
    const upstream = yield* Upstream;
    const spec = requestSpec(url, { timeoutMs: CSV_TIMEOUT_MS, retries: 1 });
    const res = yield* open(spec);
    const ct = res.headers["content-type"] ?? "";
    if (NOT_CSV.test(ct))
      return yield* inputError(`not a CSV file but ${ct}: ${url}`, "Pick a CSV resource with `resource` (see overheid_dataset), or another access type.");
    const sink = createSink(s, s.filters);
    const reader = csvReader(sink, csvDecoder(ct), maxMissing);
    const scanned = yield* upstream.scan(res, spec, (chunk) => reader.push(chunk));
    if (reader.error !== undefined) return yield* sinkFailure(reader.error);
    const stopped = scanned.stopped || scanned.over || reader.unterminated;
    if (!stopped) yield* fromPure(() => reader.end());
    const partial = stopped || reader.ragged;
    const tooBig = reader.tooBig || scanned.over;
    const { rijen, totaal, let: engineNotes = [] } = sink.result();
    const notes = [...engineNotes, ...(tooBig ? [`gestopt na ${MAX_CSV_BYTES / 1048576} MB; resultaten onvolledig`] : [])];
    if (reader.unterminated)
      notes.push(`geen afsluitend aanhalingsteken binnen ${MAX_LINE / 1048576} MB: rijen daarna zijn niet gelezen; resultaten onvolledig`);
    if (reader.ragged) notes.push("gestopt: te veel rijen met minder velden dan de kopregel; resultaten onvolledig");
    return {
      request: url,
      ...(partial ? {} : { totaal }),
      rijen: s.count && !groupBy(s) ? [] : rijen,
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
