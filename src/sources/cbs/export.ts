/**
 * A table written out while it is read: the requests of a plan one after another, a page at a time, each page turned
 * into rows and handed on before the next one is asked. The rows are those of `run`, in the order of CBS. A file is
 * never a part of the table: whatever would leave something out, or put a row in twice, is an error.
 */
import { Clock, Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { Downloads, FILE_BYTES, safeFilename, wholeDocument, type FileWriter } from "../../core/downloads.ts";
import { fromPure, inputError, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { getJson, type PageLike } from "../../core/http/odata.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { inTurn, MAX_VALUES } from "../../core/value-limit.ts";
import { dayAt } from "../../lib/dates.ts";
import { csvLine } from "../../lib/csv-write.ts";
import { lit, qs, type RawRow } from "../../lib/odata.ts";
import { csvColumns, csvFooter, csvHeader, csvRows } from "./csv.ts";
import { CBS, cbsJson, SOURCE_ID, V3_CBS, V4, type CbsError } from "./http.ts";
import { gewijzigdOf, type MetaError } from "./meta.ts";
import { askFewer, dropEmptyRows, madeOf, plan, selCodes, splitDims, toResult, valuesRead, wideRows, type DimSplit, type Plan, type Planned } from "./query.ts";
import { seenRows } from "./seen.ts";
import type { Dim, Measure, Meta, Query, Result, Row } from "./types.ts";
import { addNote } from "./util.ts";

/**
 * The most values (rows x measures) one file holds, counted as they are written. A file is for a person with a
 * spreadsheet: this is every gemeente over many years with several measures. A file also holds at most FILE_BYTES.
 */
export const FILE_VALUES = 500_000;

/**
 * The most values a file may read, and the most that the code lists may promise. A combination without any value is
 * read and counted by the code lists, but is not in the file.
 */
export const FILE_READ = 2 * FILE_VALUES;

/** A suggestion of a refusal stays this far under the size of a file: it follows from a mean width of the rows. */
const ROOM = 0.9;

/** The width that a value is counted at, before anything is read. */
const NUMBER_WIDTH = 12;
const TEXT_WIDTH = 40;

/** Rows of one v4 page. CBS gives a next link for the rest. */
export const PAGE = 25_000;

const V4_HEADERS = { accept: "application/json", Prefer: `odata.maxpagesize=${PAGE}` };

/** What has been written: rows handed on, and rows without any value left out. */
export interface Tally {
  rows: number;
  empty: number;
}

/** CBS's own zip of the whole table, which it has for Dutch v4 tables only. */
export function zipHint(meta: Meta): string {
  return meta.backend === "v4" && meta.bron.includes("/CBS/nl/")
    ? ` CBS has a zip of the whole table at https://datasets.cbs.nl/CSV/CBS/nl/${meta.id} (it can be hundreds of megabytes).`
    : "";
}

/** The bytes of one cell of text as the file holds it, with what separates it from the next. */
function cellBytes(text: string): number {
  // the line ends in two characters where another cell has one
  return Buffer.byteLength(csvLine([text])) - 1;
}

/** The bytes that the code and the title of a dimension take in a row, as a mean over the selected codes. */
function dimWidth(q: Query, p: Planned, d: Dim): number {
  const list = p.cls[d.id];
  if (!list) return 0;
  const titles = new Map(list.codes.map((c) => [c.id, c.title]));
  const codes = selCodes(q.sel[d.id] ?? {}, list);
  let sum = 0;
  for (const code of codes) sum += cellBytes(code) + cellBytes(titles.get(code) ?? code);
  return codes.length ? sum / codes.length : 0;
}

/** The estimated bytes of a row with these measures. One pass over the selected codes, whatever is asked of it. */
export type RowWidth = (measures: readonly Measure[]) => number;

export function rowWidth(q: Query, p: Planned): RowWidth {
  let dims = 0;
  for (const d of q.meta.dims) if (p.counts[d.id] !== 1) dims += dimWidth(q, p, d);
  return (measures) => measures.reduce((sum, m) => sum + (m.type === "String" ? TEXT_WIDTH : NUMBER_WIDTH) + 1, dims);
}

/** What to ask instead of a file that is too large: at most FILE_VALUES values, and room to spare in FILE_BYTES. */
export function fileHint(q: Query, p: Planned, width: RowWidth): string {
  const fits = (x: Query, y: Plan) => y.rows * x.measures.length <= FILE_VALUES && y.rows * width(x.measures) <= ROOM * FILE_BYTES;
  return `${askFewer(q, p, fits)}${zipHint(q.meta)}`;
}

const HOLDS = `a file holds at most ${FILE_VALUES} values and ${FILE_BYTES / (1024 * 1024)} MB`;

/** Why a plan gives no file, from the code lists alone; undefined when the export may start. */
function refusedPlan(q: Query, p: Planned, width: () => RowWidth): string | undefined {
  const values = p.rows * q.measures.length;
  if (values > FILE_READ) return `this question reads about ${values} values (${madeOf(q, p)}); ${HOLDS}`;
  const row = width()(q.measures);
  // twice: the mean width can be far from what the rows with values take, and rows without any are left out
  if (p.rows * row <= 2 * FILE_BYTES) return undefined;
  return `this file would be about ${Math.round((p.rows * row) / (1024 * 1024))} MB (${p.rows} rows of about ${Math.round(row)} bytes); ${HOLDS}`;
}

/** Whether `asFile` would start on this plan. */
export function fileFits(q: Query, p: Planned): boolean {
  return refusedPlan(q, p, () => rowWidth(q, p)) === undefined;
}

function tooLarge(q: Query, p: Planned): ToolInputError {
  return inputError(`this file would hold more than ${FILE_VALUES} values, the most a file holds`, fileHint(q, p, rowWidth(q, p)));
}

function tooMuchRead(q: Query, p: Planned): ToolInputError {
  return inputError(`this question reads more than ${FILE_READ} values, the most one file reads`, fileHint(q, p, rowWidth(q, p)));
}

/** The hint of a file that outgrew its size: the suggestion by what the rows written so far took. */
export function measuredHint(q: Query, p: Planned, bytes: number, rows: number): string {
  const estimated = rowWidth(q, p);
  const factor = rows > 0 ? bytes / rows / estimated(q.measures) : 1;
  return fileHint(q, p, (measures) => estimated(measures) * factor);
}

/** A refusal of what CBS answers while a file is written: asking again can give another answer. */
function refusal(q: Query, message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE_ID, status: 0, message: `${q.meta.id}: ${message}`, reason: "refused" });
}

/** A page of data: a CBS that fails while it answers can send an error with status 200, in place of rows or after them. */
type Page = PageLike<RawRow> & { error?: unknown; "odata.error"?: unknown };

function rowsOfPage(q: Query, page: Page | null): RawRow[] {
  if (!Array.isArray(page?.value) || page.error !== undefined || page["odata.error"] !== undefined) {
    throw refusal(q, "CBS answered without the rows of the table, so the file was not made; ask again later");
  }
  return page.value;
}

/** Notes that `url` is asked now. A next link to a page that was already asked would go round for ever. */
export function askOnce(q: Query, asked: Set<string>, url: string): void {
  const address = URL.canParse(url) ? new URL(url).href : url;
  if (asked.has(address)) throw refusal(q, "CBS gave the address of a page that was already read, so the file was not made; ask again later");
  asked.add(address);
}

/** The date CBS last changed the table, asked of the catalog itself: the cached one can be a day old. */
const modifiedNow = Effect.fn("cbs.modifiedNow")(function* (q: Query): Effect.fn.Return<string | undefined, CbsError, Upstream> {
  const $filter = `Identifier eq ${lit(q.meta.id)}`;
  const $select = "Identifier,Modified";
  const url = q.meta.backend === "v4" ? `${V4}/CBS/Datasets${qs({ $filter, $select })}` : `${V3_CBS}/ODataCatalog/Tables${qs({ $format: "json", $filter, $select })}`;
  const list = yield* cbsJson<{ value?: { Modified?: string }[] }>(url);
  return list.value?.[0]?.Modified;
});

/** The state of one export. `first` says of a combination whether it was not written yet, so that none is twice. */
interface Progress {
  q: Query;
  p: Planned;
  split: DimSplit;
  first: (codes: readonly string[]) => boolean;
  read: number;
  /** Data requests made, over all requests of the plan. */
  requests: number;
  tally: Tally;
}

/** The finished combinations as rows of the file: counted, and never one a second time. */
function finished(s: Progress, done: readonly [string, Row][]): Row[] {
  const rows: Row[] = [];
  const { varying } = s.split;
  const codes = new Array<string>(varying.length);
  for (const [, row] of done) {
    for (let i = 0; i < varying.length; i++) codes[i] = String(row[(varying[i] as Dim).id]);
    if (!s.first(codes)) throw refusal(s.q, "CBS sent the values of one row apart");
    rows.push(row);
  }
  const kept = dropEmptyRows(s.q, s.split.varying, rows);
  s.tally.empty += kept.dropped;
  s.tally.rows += kept.rows.length;
  if (s.tally.rows * s.q.measures.length > FILE_VALUES) throw tooLarge(s.q, s.p);
  return kept.rows;
}

/**
 * The first page of one request: v4 ordered by Id, so that the values of one row come together; v3 as a feed. Where a
 * v3 address has a `$top`, a page holds at most `MAX_VALUES` values and the rest is asked in next parts (`nextPart`).
 */
function firstPage(q: Query, url: string): string {
  if (q.meta.backend === "v4") return `${url}&$orderby=Id`;
  return url.replace("/ODataApi/", "/ODataFeed/").replace(/\$top=\d+/, `$top=${Math.floor(MAX_VALUES / q.measures.length)}`);
}

// a next link of CBS may write the `$` as `%24`
const TOP = /(?:\$|%24)top=(\d+)/;
const SKIP = /((?:\$|%24)skip=)(\d+)/;

/**
 * The part after a page of `rows` rows that came without a next link: an address with a `$top` is done only when it
 * brought fewer rows than that.
 */
function nextPart(address: string, rows: number): string | undefined {
  const top = Number(TOP.exec(address)?.[1]);
  if (rows !== top) return undefined;
  const skip = Number(SKIP.exec(address)?.[2] ?? 0) + top;
  return SKIP.test(address) ? address.replace(SKIP, (_, name: string) => `${name}${skip}`) : `${address}&$skip=${skip}`;
}

/** One request, page by page. The combination a page ends with may go on in the next one: it waits for that. */
const writeRequest = Effect.fn("cbs.writeRequest")(function* <E, R>(
  s: Progress,
  first: string,
  each: (rows: Row[]) => Effect.Effect<void, E, R>,
): Effect.fn.Return<void, E | CbsError | ToolInputError, R | Upstream> {
  const v3 = s.q.meta.backend === "v3";
  const options = { ...CBS, ...(v3 ? {} : { headers: V4_HEADERS }) };
  const asked = new Set<string>();
  let url: string | undefined = firstPage(s.q, first);
  let open = new Map<string, Row>();
  let waiting: string | undefined;
  while (url !== undefined) {
    const address: string = url;
    yield* fromPure(() => askOnce(s.q, asked, address));
    s.requests++;
    const page: Page = yield* getJson<Page, UpstreamError>(address, options);
    const got = yield* fromPure(() => rowsOfPage(s.q, page));
    url = page["@odata.nextLink"] ?? page["odata.nextLink"] ?? nextPart(address, got.length);
    // a v3 row holds every measure
    s.read += got.length * (v3 ? s.q.measures.length : 1);
    if (s.read > FILE_READ) return yield* Effect.fail(tooMuchRead(s.q, s.p));
    const done = yield* fromPure(() => {
      waiting = wideRows(s.q, s.split, got, open) ?? waiting;
      if (url === undefined) waiting = undefined;
      const held = waiting === undefined ? undefined : open.get(waiting);
      if (waiting !== undefined) open.delete(waiting);
      const rows = finished(s, [...open]);
      open = new Map(waiting === undefined || held === undefined ? [] : [[waiting, held]]);
      return rows;
    });
    if (done.length) yield* each(done);
  }
});

/** The day of the change, as the file and the answer name it. */
type Changed = ReturnType<typeof gewijzigdOf>;

/**
 * Every request of the plan. Next links skip a number of rows, so a table that is published anew between two pages can
 * lose rows: then the date of the table is another one afterwards, and there is no file.
 */
const writeRequests = Effect.fn("cbs.writeRequests")(function* <E, R>(
  q: Query,
  p: Planned,
  tally: Tally,
  each: (rows: Row[]) => Effect.Effect<void, E, R>,
): Effect.fn.Return<Changed, E | CbsError | ToolInputError, R | Upstream> {
  const split = yield* fromPure(() => splitDims(q, p.cls));
  const first = seenRows(split.varying.map((d) => selCodes(q.sel[d.id] ?? {}, p.cls[d.id] ?? { codes: [], groups: [] })));
  const s: Progress = { q, p, split, first, read: 0, requests: 0, tally };
  const before = yield* modifiedNow(q);
  for (const url of p.urls) yield* writeRequest(s, url, each);
  if (s.requests > 1 && (yield* modifiedNow(q)) !== before) {
    return yield* refusal(q, "CBS published a new version of the table while it was read, so the file was not made; ask again");
  }
  return gewijzigdOf(before?.slice(0, 10));
});

/**
 * Reads the requests of `p` and hands `each` the rows of every page, counting them in `tally`. Nothing is read from or
 * kept in the cache. It waits for a place like `run`, and holds it while it writes. The caller checks the plan first
 * (`fileFits`). It returns the day CBS last changed the table, where the catalog says it.
 */
export const writeTable = Effect.fn("cbs.writeTable")(function* <E, R>(
  q: Query,
  p: Planned,
  tally: Tally,
  each: (rows: Row[]) => Effect.Effect<void, E, R>,
): Effect.fn.Return<Changed, E | CbsError | ToolInputError, R | Upstream | Memo> {
  return yield* inTurn(valuesRead(q, p), writeRequests(q, p, tally, each), SOURCE_ID);
});

/** Rows of a file that the answer shows. */
const SHOWN = 5;

/** The plan of a file. It is answered in no rows or cells, so only what it reads and how large it gets can be too much. */
const planFile = Effect.fn("cbs.planFile")(function* (q: Query): Effect.fn.Return<Planned, MetaError, Upstream | Cache> {
  const p = yield* plan(q);
  yield* fromPure(() => {
    const message = refusedPlan(q, p, () => rowWidth(q, p));
    if (message !== undefined) throw inputError(message, fileHint(q, p, rowWidth(q, p)));
  });
  return p;
});

/** The answer of `cbs_query` with `asFile`: the first rows, the number of rows and the link to the CSV of them all. */
export type FileAnswer = Result & { rijenTotaal: number; bestand: Record<string, string | number> };

/** Every row of the selection as a CSV behind a link. `note` is what the tool has to say about the selection it made. */
export const exportTable = Effect.fn("cbs.exportTable")(function* (q: Query, note: string | undefined): Effect.fn.Return<FileAnswer, MetaError, Upstream | Cache | Memo | Downloads> {
  const downloads = yield* Downloads;
  const p = yield* planFile(q);
  const split = yield* fromPure(() => splitDims(q, p.cls));
  const date = dayAt(yield* Clock.currentTimeMillis);
  const tally: Tally = { rows: 0, empty: 0 };
  const file = { source: SOURCE_ID, filename: safeFilename(`cbs-${q.meta.id}-${date}.csv`), licence: "Bron: CBS, CC BY 4.0" };
  const columns = csvColumns(q, split.varying);
  const shown: Row[] = [];
  let changed: Changed = {};
  function answer(): Result {
    const r = toResult(q, p, split.fixed, { rows: shown, dropped: tally.empty });
    Object.assign(r, changed);
    if (note) addNote(r, note);
    return r;
  }
  const write: FileWriter<MetaError, Upstream | Memo> = (add) =>
    Effect.gen(function* () {
      yield* add(csvHeader(columns));
      changed = yield* writeTable(q, p, tally, (rows) => {
        // a few rows
        for (let i = 0; shown.length < SHOWN && i < rows.length; i++) shown.push(rows[i] as Row);
        return add(csvRows(columns, rows));
      });
      yield* add(csvFooter(q, answer(), date));
    });
  const offer = yield* downloads.offerFile(file, write, (bytes) => measuredHint(q, p, bytes, tally.rows));
  return { ...answer(), rijenTotaal: tally.rows, bestand: wholeDocument(offer, file, { parts: "", cli: "" }) };
});
