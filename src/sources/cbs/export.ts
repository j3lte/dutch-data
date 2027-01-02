/**
 * A table written out while it is read: the requests of a plan one after another, a page at a time, each page turned
 * into rows and handed on before the next one is asked. The rows are those of `run`, in the order of CBS. A file is
 * never a part of the table: whatever would leave something out, or put a row in twice, is an error.
 */
import { Clock, Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { Downloads, safeFilename, wholeDocument } from "../../core/downloads.ts";
import { fromPure, inputError, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { getJson, type PageLike } from "../../core/http/odata.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { inTurn, MAX_VALUES } from "../../core/value-limit.ts";
import { dayAt } from "../../lib/dates.ts";
import { lit, qs, type RawRow } from "../../lib/odata.ts";
import { csvColumns, csvFooter, csvHeader, csvRows } from "./csv.ts";
import { CBS, cbsJson, SOURCE_ID, V3_CBS, V4, type CbsError } from "./http.ts";
import { gewijzigdOf, type MetaError } from "./meta.ts";
import { askFewer, assertReadable, dropEmptyRows, plan, splitDims, toResult, tooManyRead, valuesRead, wideRows, type DimSplit, type Planned } from "./query.ts";
import type { Meta, Query, Result, Row } from "./types.ts";
import { addNote } from "./util.ts";

/**
 * The most values (rows x measures) one file holds, counted as they are written. A file is for a person with a
 * spreadsheet: this is every gemeente over many years, and with one measure it still fits in the size of one file.
 */
export const FILE_VALUES = 100_000;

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

function tooLarge(q: Query, p: Planned): ToolInputError {
  return inputError(`this file would hold more than ${FILE_VALUES} values, the most a file holds`, `${askFewer(q, p, FILE_VALUES)}${zipHint(q.meta)}`);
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
function askOnce(q: Query, asked: Set<string>, url: string): void {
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

/**
 * The state of one export. `written` holds the key of every combination handed on, so that none is written twice; it
 * costs one short string per combination read, and no more than MAX_VALUES values are read.
 */
interface Progress {
  q: Query;
  p: Planned;
  split: DimSplit;
  written: Set<string>;
  read: number;
  /** Data requests made, over all requests of the plan. */
  requests: number;
  tally: Tally;
}

/** The finished combinations as rows of the file: counted, and never one a second time. */
function finished(s: Progress, done: readonly [string, Row][]): Row[] {
  const rows: Row[] = [];
  for (const [key, row] of done) {
    if (s.written.has(key)) throw refusal(s.q, "CBS sent the values of one row apart");
    s.written.add(key);
    rows.push(row);
  }
  const kept = dropEmptyRows(s.q, s.split.varying, rows);
  s.tally.empty += kept.dropped;
  s.tally.rows += kept.rows.length;
  if (s.tally.rows * s.q.measures.length > FILE_VALUES) throw tooLarge(s.q, s.p);
  return kept.rows;
}

/** The first page of one request: v4 ordered by Id, so that the values of one row come together; v3 as a feed. */
function firstPage(q: Query, url: string): string {
  return q.meta.backend === "v4" ? `${url}&$orderby=Id` : url.replace("/ODataApi/", "/ODataFeed/");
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
    url = page["@odata.nextLink"] ?? page["odata.nextLink"];
    // a v3 row holds every measure
    s.read += got.length * (v3 ? s.q.measures.length : 1);
    if (s.read > MAX_VALUES) return yield* tooManyRead();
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
  const s: Progress = { q, p, split, written: new Set(), read: 0, requests: 0, tally };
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
 * (`assertReadable`). It returns the day CBS last changed the table, where the catalog says it.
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

/** The plan of a file. It is answered in no rows or cells, so only what it reads can be too much. */
const planFile = Effect.fn("cbs.planFile")(function* (q: Query): Effect.fn.Return<Planned, MetaError, Upstream | Cache> {
  const p = yield* plan(q);
  yield* fromPure(() => assertReadable(q, p, { suggest: FILE_VALUES })).pipe(
    Effect.catchTag("ToolInputError", (e) => Effect.fail(new ToolInputError({ message: e.message, hint: `${e.hint} A file holds at most ${FILE_VALUES} values.${zipHint(q.meta)}` }))),
  );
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
  const file = { source: SOURCE_ID, filename: safeFilename(`cbs-${q.meta.id}-${date}.csv`), licence: "Bron: CBS, CC BY 4.0" };
  const columns = csvColumns(q, split.varying);
  const tally: Tally = { rows: 0, empty: 0 };
  const shown: Row[] = [];
  let changed: Changed = {};
  function answer(): Result {
    const r = toResult(q, p, split.fixed, { rows: shown, dropped: tally.empty });
    Object.assign(r, changed);
    if (note) addNote(r, note);
    return r;
  }
  const offer = yield* downloads.offerFile(file, (add) =>
    Effect.gen(function* () {
      yield* add(csvHeader(columns));
      changed = yield* writeTable(q, p, tally, (rows) => {
        // a few rows
        for (let i = 0; shown.length < SHOWN && i < rows.length; i++) shown.push(rows[i] as Row);
        return add(csvRows(columns, rows));
      });
      yield* add(csvFooter(q, answer(), date));
    }),
  );
  return { ...answer(), rijenTotaal: tally.rows, bestand: wholeDocument(offer, file, { parts: "", cli: "" }) };
});
