/** bekendmakingen_search: filters → CQL, one request (items or grouped counts), the checks of soort/activiteit on an empty answer, the result. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { SRU_MAX_START } from "../shared/koop-sru.ts";
import { groupCounts, locateBij, prefixType, resolveCreator, searchPage, verifyTerms, type Bij, type Page, type Paging } from "./client.ts";
import { isPersonRubriek, soortValue, type Filters, type Geo } from "./cql.ts";
import { BRON, moreGroupsNote, NOTE_CAP, NOTE_ESTIMATE, NOTE_GEO, NOTE_ORG, NOTE_SOORT_OVERLAP, SHARED_NAMES, sharedNameNote } from "./notes.ts";

/** The highest `top` the tool takes. */
export const MAX_TOP = 100;

type SearchError = ToolInputError | UpstreamError | SourceUnavailable;
type SearchFn<A> = Effect.fn.Return<A, SearchError, Upstream | Cache>;
type Obj = Record<string, unknown>;

export interface SearchInput {
  zoek?: string;
  alleenTitel?: boolean;
  blad?: string;
  organisatie?: string;
  organisatietype?: string;
  soort?: string;
  activiteit?: string;
  van?: string;
  tot?: string;
  bij?: string;
  straalM: number;
  groepeerOp?: string;
  top: number;
  limit: number;
  start?: number;
  relevantie?: boolean;
}

/** The rubriek to filter on; the ones about private persons are not served. */
export function soortFilter(input: string): string {
  const soort = soortValue(input);
  if (isPersonRubriek(soort)) throw inputError(`soort "${soort}" is not served: publications about private persons`, "Pick another soort; groepeerOp=soort lists the values.");
  return soort;
}

function filtersOf(i: SearchInput, soort: string | undefined, creator: string | undefined, geo: Geo | undefined): Filters {
  return {
    zoek: i.zoek,
    alleenTitel: i.alleenTitel,
    blad: i.blad,
    // the prefix is dropped from the name, so what it said is kept as the type
    organisatietype: i.organisatietype ?? prefixType(i.organisatie ?? ""),
    creator,
    soort,
    activiteit: i.activiteit?.trim().toLowerCase(),
    van: i.van,
    tot: i.tot,
    geo,
  };
}

/** An empty answer for a soort or activiteit may be a typo: check the value against the published ones, and retry once in their spelling. */
const withTermCheck = Effect.fn("bekendmakingen.withTermCheck")(function* <A extends { totaal: number }>(f: Filters, run: (g: Filters) => Effect.Effect<A, SearchError, Upstream | Cache>): SearchFn<A> {
  const first = yield* run(f);
  if (first.totaal > 0 || !(f.soort || f.activiteit)) return first;
  const checked = yield* verifyTerms(f);
  return checked.soort === f.soort && checked.activiteit === f.activiteit ? first : yield* run(checked);
});

/** The blad or organisatietype that separates a gemeente from a provincie of the same name. */
const ONE_BODY_BLADEN: ReadonlySet<string> = new Set(["gemeenteblad", "provinciaalblad", "waterschapsblad"]);

function nameNotes(f: Filters): string[] {
  const narrowed = f.organisatietype !== undefined || ONE_BODY_BLADEN.has(f.blad ?? "");
  return f.creator && SHARED_NAMES.has(f.creator) && !narrowed ? [sharedNameNote(f.creator)] : [];
}

/** "gemeente Limburg" finds nothing and Limburg is a provincie: say where the type came from. */
function prefixNotes(i: SearchInput, totaal: number): string[] {
  const type = prefixType(i.organisatie ?? "");
  if (totaal > 0 || type === undefined || i.organisatietype !== undefined) return [];
  return [`organisatietype ${type} was read from the prefix in "${i.organisatie}": drop the prefix if that body is not meant.`];
}

/** The place used for `bij`. */
function placeOf(bij: Bij | undefined): Obj {
  return bij ? { bij: bij.plaats } : {};
}

/** The published name, when it is not what was asked for. */
function resolvedName(f: Filters, i: SearchInput): Obj {
  return f.creator && f.creator !== i.organisatie ? { organisatie: f.creator } : {};
}

function groupNotes(f: Filters, i: SearchInput, groep: string, shown: number): string[] {
  return [
    NOTE_ESTIMATE,
    ...(i.bij ? [NOTE_GEO] : []),
    ...(groep === "organisatie" && !f.blad && !f.organisatietype ? [NOTE_ORG] : []),
    ...(shown >= i.top ? [moreGroupsNote(i.top, MAX_TOP)] : []),
    ...(groep === "soort" ? [NOTE_SOORT_OVERLAP] : []),
    ...nameNotes(f),
  ];
}

function itemsOutput(page: Page, p: Paging, f: Filters, bij: boolean): Obj {
  const next = p.start + page.fetched;
  const notities: string[] = [];
  notities.push(NOTE_ESTIMATE);
  if (bij) notities.push(NOTE_GEO);
  if (page.totaal > SRU_MAX_START + 1) notities.push(NOTE_CAP);
  notities.push(...nameNotes(f));
  return {
    totaal: page.totaal,
    getoond: page.rows.length,
    ...(p.start > 1 ? { vanaf: p.start } : {}),
    // totaal is an estimate: a short page is the end
    ...(page.fetched >= p.limit && next <= page.totaal && next <= SRU_MAX_START ? { volgende: next } : {}),
    items: page.rows,
    ...(notities.length ? { notities } : {}),
    bron: BRON,
  };
}

const items = Effect.fn("bekendmakingen.items")(function* (f: Filters, i: SearchInput, bij: Bij | undefined): SearchFn<Obj> {
  const paging: Paging = { limit: i.limit, start: i.start ?? 1, relevantie: i.relevantie ?? false };
  const page = yield* withTermCheck(f, (g) => searchPage(g, paging, bij?.rd));
  const out = itemsOutput(page, paging, f, bij !== undefined);
  const notities = [...((out.notities as string[] | undefined) ?? []), ...prefixNotes(i, page.totaal)];
  return { ...resolvedName(f, i), ...placeOf(bij), ...out, ...(notities.length ? { notities } : {}) };
});

const grouped = Effect.fn("bekendmakingen.grouped")(function* (f: Filters, i: SearchInput, bij: Bij | undefined, groep: string): SearchFn<Obj> {
  const counts = yield* withTermCheck(f, (g) => groupCounts(g, groep, i.top));
  const notities = [...groupNotes(f, i, groep, counts.groepen.length), ...prefixNotes(i, counts.totaal)];
  return { ...resolvedName(f, i), ...placeOf(bij), totaal: counts.totaal, groepen: counts.groepen, notities, bron: BRON };
});

export const searchRun = Effect.fn("bekendmakingen.search")(function* (i: SearchInput): SearchFn<Obj> {
  if (i.van && i.tot && i.van > i.tot) return yield* inputError(`van ${i.van} is after tot ${i.tot}`, "Swap the dates.");
  if (i.alleenTitel && !i.zoek) return yield* inputError("alleenTitel needs zoek", "Give the title words in zoek, or drop alleenTitel.");
  const soort = i.soort ? yield* fromPure(() => soortFilter(i.soort as string)) : undefined;
  const [bij, creator] = yield* Effect.all([i.bij ? locateBij(i.bij, i.straalM) : Effect.succeed(undefined), i.organisatie ? resolveCreator(i.organisatie) : Effect.succeed(undefined)], { concurrency: 2 });
  const f = filtersOf(i, soort, creator, bij?.geo);
  return i.groepeerOp ? yield* grouped(f, i, bij, i.groepeerOp) : yield* items(f, i, bij);
});
