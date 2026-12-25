/**
 * What the PDOK index adds to an answer: the list of nationwide APIs next to a catalog search, the access route of an
 * outdated record, and what to say about a link on a retired service.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { accessOf, classify, goneServices, needsPdok, type CkanPackage, type Toegang } from "./access.ts";
import { toHit, type Filters, type Hit, type SearchResult } from "./catalog.ts";
import { pdokApis, type PdokIndex } from "./pdok-index.ts";
import { matchPdok, pdokByTitle, type PdokHit } from "./pdok-match.ts";

/** Stands for an index that was not needed. */
export const NO_INDEX: PdokIndex = { apis: [] };

const NOT_CHECKED = "De landelijke PDOK-lijst (api.pdok.nl) kon niet worden gelezen en is niet gecontroleerd.";

/** The catalog filters the index can honour: every PDOK API is an open API. Any other filter leaves the list out. */
const HONOURED: ReadonlySet<string> = new Set(["api", "open"]);

export function listsPdok(f: Filters): boolean {
  return Object.keys(f).every((k) => HONOURED.has(k));
}

export interface Listed {
  cat: SearchResult;
  datasets: Hit[];
  hits: PdokHit[];
  /** `pdok` or `pdok_let`, or nothing: the keys of the answer. */
  keys: { pdok?: { titel: string; endpoint: string; wat: string }[]; pdok_let?: string };
}

function staleText(fetchedAt: number): string {
  return `De PDOK-lijst is van ${new Date(fetchedAt).toISOString().slice(0, 10)}; api.pdok.nl gaf nu geen antwoord.`;
}

function listKeys(hits: readonly PdokHit[], index: PdokIndex, listing: boolean): Listed["keys"] {
  if (hits.length)
    return { pdok: hits.map(({ titel, endpoint, wat }) => ({ titel, endpoint, wat })), ...(index.verouderd === undefined ? {} : { pdok_let: staleText(index.verouderd) }) };
  return listing && index.fout ? { pdok_let: NOT_CHECKED } : {};
}

/**
 * The catalog search and, when `words` can be listed, the index at the same time. Without them the index is read only
 * for a hit that needs it: then it comes after the catalog, so a hanging index adds up to 3 s, once per 10 minutes.
 */
export const searchWithPdok = Effect.fn("overheid.searchWithPdok")(function* <E, R>(
  search: Effect.Effect<SearchResult, E, R>,
  words: string | undefined,
): Effect.fn.Return<Listed, E, R | Upstream | Cache> {
  const [cat, listed] = yield* Effect.all([search, words === undefined ? Effect.succeed(undefined) : pdokApis()], { concurrency: 2 });
  const index = listed ?? (cat.records.some(needsPdok) ? yield* pdokApis() : NO_INDEX);
  const byTitle = pdokByTitle(index.apis);
  const hits = words === undefined ? [] : matchPdok(words, index.apis);
  return { cat, datasets: cat.records.map((d) => toHit(d, accessOf(d, byTitle))), hits, keys: listKeys(hits, index, words !== undefined) };
});

/** The index, only when the answer about this record can use it. */
export const indexFor = Effect.fn("overheid.indexFor")(function* (d: CkanPackage): Effect.fn.Return<PdokIndex, ToolFailure, Upstream | Cache> {
  return needsPdok(d) ? yield* pdokApis() : NO_INDEX;
});

/** An API that may hold what a record with only dead links had: by its title, so not certain. */
export function alternative(d: CkanPackage, index: PdokIndex): PdokHit | undefined {
  return matchPdok(d.title ?? "", index.apis)[0];
}

function goneText(gone: readonly string[]): string {
  return `${gone.join(" en ")} bestaat niet meer (gecontroleerd 2026-12-25)`;
}

/** Whether `accessOf` pointed the record somewhere else than its own links. */
function isSwapped(d: CkanPackage, t: Toegang): boolean {
  return t.type === "ogc-api" && classify(d).endpoint !== t.endpoint;
}

/** Why the access route is not one of the record's own links; undefined when it is. */
export function swapNote(d: CkanPackage, t: Toegang): string | undefined {
  if (!isSwapped(d, t)) return undefined;
  const gone = goneServices(d);
  const why = gone.length ? `dode links: ${goneText(gone)}` : "het record linkt geen bevraagbare service";
  return `${why}; dit is de landelijke PDOK-API met dezelfde titel`;
}

/** The notes about a record's access route, for overheid_dataset. */
export function accessNote(d: CkanPackage, t: Toegang, index: PdokIndex): string | undefined {
  const gone = goneServices(d);
  const swapped = swapNote(d, t);
  if (swapped) return swapped;
  const parts = gone.length ? [goneText(gone)] : [];
  if (t.type === "vervallen") {
    const alt = alternative(d, index);
    if (alt) parts.push(`mogelijk verwant: "${alt.titel}" (${alt.endpoint})`);
    else if (index.fout) parts.push(NOT_CHECKED);
  }
  return parts.length ? parts.join("; ") : undefined;
}
