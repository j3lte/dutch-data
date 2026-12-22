/** tenderned_search: publications by buyer, keyword, CPV, type, procedure, period and closing date, one list request. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { resolveBuyers, type Resolved } from "./buyers.ts";
import { PERSON_S, tnGet, type TnError, tnToday } from "./client.ts";
import { NOTICE_TYPES } from "./codes.ts";
import { codesOf, filterEntries, rangeOf, type Entries, type Filters } from "./filters.ts";
import { listRow } from "./shape.ts";

type Obj = Record<string, unknown>;

export interface SearchInput extends Filters {
  sortering?: "nieuwste" | "relevantie" | undefined;
  limit: number;
  pagina: number;
}

/** The list route's page index is 0..99 whatever the size (101st page answers 400). */
export const MAX_PAGES = 100;
const LIST_TTL_S = 900;
/**
 * TenderNed's list is complete from about mid-2021: yearly totals were 982 (2017), 1 212, 1 626, 2 695 (2020), then
 * 15 017 in 2021 with the jump inside the year (2021-06 1 363 → 2021-07 2 180), and 22–28k a year after (checked
 * 2026-12-21). Older publications are only partly kept; it may be a rolling retention, so the live test watches the
 * monthly count of 2021-07 against 2020-07 and will notice a shift.
 */
export const COVERAGE_FROM = "2021-07-01";
const COVERAGE_NOTE = `TenderNed's history is complete from about mid-2021 (${COVERAGE_FROM}); older years are only partly kept, so counts that reach back before then undercount.`;

/** The coverage caveat when a period starts before mid-2021, or (`openStart`, for counts) has no start: the whole history. */
export function coverageNotes(from: string | undefined, openStart = true): string[] {
  if (from === undefined) return openStart ? [COVERAGE_NOTE] : [];
  return from < COVERAGE_FROM ? [COVERAGE_NOTE] : [];
}

const OPEN_NOTE = "open: totaal counts publications, not tenders: a rectification counts next to its tender, and early terminations are included.";
const MOVED_NOTE = "sluitingsDatum is that of each publication: a later notice can move or end it; tenderned_tender shows the current state.";

/** What `open` counts, for search and count alike. */
export function openNotes(open: boolean | undefined): string[] {
  return open ? [OPEN_NOTE, MOVED_NOTE] : [];
}

/** The rows of a terminated procedure: the termination itself, and others of its kenmerk on this page. */
function terminatedNotes(rows: readonly Obj[]): string[] {
  const own = new Set(rows.filter((r) => r.isVroegtijdigeBeeindiging === true || (r.typePublicatie as Obj | undefined)?.code === "VBE"));
  if (own.size === 0) return [];
  const ended = new Set([...own].map((r) => r.kenmerk));
  ended.delete(undefined);
  ended.delete(null);
  const ids = rows.filter((r) => own.has(r) || ended.has(r.kenmerk)).map((r) => r.publicatieId);
  return [`Terminated early, not open for bids: ${ids.join(", ")}.`];
}

/** A closing date that has passed is history: only one still ahead can be moved or end early. */
function anyAhead(rows: readonly Obj[], today: string): boolean {
  return rows.some((r) => typeof r.sluitingsDatum === "string" && r.sluitingsDatum.slice(0, 10) >= today);
}

function stateNotes(i: SearchInput, rows: readonly Obj[], today: string): string[] {
  const tenders = codesOf(NOTICE_TYPES, i.publicatieType).includes("AAO") && anyAhead(rows, today);
  // a Set: open says MOVED_NOTE too
  return [...new Set([...openNotes(i.open), ...terminatedNotes(rows), ...(tenders ? [MOVED_NOTE] : [])])];
}

interface Page {
  content?: Obj[];
  totalElements?: number;
}

/** The 400/422 answer of a list route: the upstream message, or for an empty 400 the likely culprit. */
export function badList(hadBuyerIds: boolean): (message: string | undefined) => ToolInputError {
  return (message) => {
    if (message === undefined && hadBuyerIds) return inputError("TenderNed does not know one of the opdrachtgever ids", "Use tenderned_buyers to find the id of an organisation.");
    return inputError(message ?? "TenderNed refused the query", "Check the filter values: codes are in the parameter descriptions, tenderned_buyers finds an opdrachtgever.");
  };
}

/** One list page of the filters (cached 15 minutes, never served older than an hour: raw rows). `size` 1 is a count. */
export const listPage = Effect.fn("tenderned.listPage")(function* (entries: Entries, page: number, size: number, hadBuyerIds: boolean, ttlSeconds = LIST_TTL_S): Effect.fn.Return<Page, TnError, Upstream | Cache> {
  return yield* tnGet<Page>("/publicaties", [...entries, ["page", String(page)], ["size", String(size)]], { ttlSeconds, staleSeconds: PERSON_S, badRequest: badList(hadBuyerIds) });
});

/** Buyers resolved to ids, or none; the filters are checked first so bad input costs no request. */
export const withBuyers = Effect.fn("tenderned.withBuyers")(function* (f: Filters): Effect.fn.Return<{ entries: Entries; resolved: Resolved | undefined }, TnError, Upstream | Cache> {
  const plain = yield* fromPure(() => filterEntries(f));
  const names = f.opdrachtgever ?? [];
  if (names.length === 0) return { entries: plain, resolved: undefined };
  const resolved = yield* resolveBuyers(names);
  return { entries: yield* fromPure(() => filterEntries(f, resolved.buyers.map((b) => b.id))), resolved };
});

function sortEntries(i: SearchInput): Entries {
  if (i.sortering === "relevantie") {
    if (!i.zoek?.trim()) throw inputError("sortering relevantie needs zoek", "Give a search text, or use nieuwste (the default).");
    return [["sort", "relevantie"]];
  }
  // with a search the API orders by relevance unless told otherwise
  return i.zoek?.trim() ? [["sort", "tappublicatiedatum"]] : [];
}

function pageIndex(i: SearchInput): number {
  if (i.pagina > MAX_PAGES) throw inputError(`pagina ${i.pagina} is out of reach`, `TenderNed serves at most ${MAX_PAGES} pages (${MAX_PAGES * i.limit} rows with limit ${i.limit}); raise limit (max 100) or narrow the filters.`);
  return i.pagina - 1;
}

function notes(i: SearchInput, total: number, shown: number, resolved: Resolved | undefined): string[] {
  const out = [...(resolved?.notes ?? [])];
  const reach = MAX_PAGES * i.limit;
  const period = rangeOf(i.van, i.tot, "van", "tot");
  // no start: the whole history up to `tot` (inclusive) counts, so a `tot` up to the first fully covered day is early too
  const early = period.van === undefined && period.tot !== undefined && period.tot <= COVERAGE_FROM;
  out.push(...(early ? coverageNotes(undefined, true) : coverageNotes(period.van, false)));
  const end = (i.pagina - 1) * i.limit + shown;
  if (total > end && end < reach) out.push(`${total - end} more: pagina ${i.pagina + 1}`);
  else if (total > end) out.push(`only the first ${reach} of ${total} are reachable; narrow the filters`);
  return out;
}

export const tnSearch = Effect.fn("tenderned.search")(function* (input: SearchInput): Effect.fn.Return<unknown, TnError, Upstream | Cache> {
  const { entries, resolved } = yield* withBuyers(input);
  const sort = yield* fromPure(() => sortEntries(input));
  const page = yield* fromPure(() => pageIndex(input));
  const list = yield* listPage([...entries, ...sort], page, input.limit, resolved !== undefined);
  const rows = (list.content ?? []).map(listRow);
  const totaal = list.totalElements ?? rows.length;
  const n = [...stateNotes(input, list.content ?? [], yield* tnToday()), ...notes(input, totaal, rows.length, resolved)];
  return {
    totaal,
    getoond: rows.length,
    pagina: input.pagina,
    ...(resolved ? { opdrachtgevers: resolved.buyers } : {}),
    aanbestedingen: rows,
    ...(n.length ? { notes: n } : {}),
  };
});
