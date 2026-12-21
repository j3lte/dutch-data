/** bekendmakingen_search: filters → CQL, one request (items or grouped counts), the checks of soort/activiteit on an empty answer, the result. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { SRU_MAX_START } from "../shared/koop-sru.ts";
import { groupCounts, locateBij, resolveCreator, searchPage, verifyTerms, type Page, type Paging, type Rd } from "./client.ts";
import { isPersonRubriek, soortValue, type Filters, type Geo } from "./cql.ts";
import { BRON, NOTE_CAP, NOTE_ESTIMATE, NOTE_GEO, NOTE_ORG } from "./notes.ts";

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
    organisatietype: i.organisatietype,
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

function itemsOutput(page: Page, p: Paging, bij: boolean): Obj {
  const next = p.start + page.fetched;
  const notities: string[] = [];
  notities.push(NOTE_ESTIMATE);
  if (bij) notities.push(NOTE_GEO);
  if (page.totaal > SRU_MAX_START + 1) notities.push(NOTE_CAP);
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

const items = Effect.fn("bekendmakingen.items")(function* (f: Filters, i: SearchInput, rd: Rd | undefined): SearchFn<Obj> {
  const paging: Paging = { limit: i.limit, start: i.start ?? 1, relevantie: i.relevantie ?? false };
  const page = yield* withTermCheck(f, (g) => searchPage(g, paging, rd));
  return itemsOutput(page, paging, rd !== undefined);
});

const grouped = Effect.fn("bekendmakingen.grouped")(function* (f: Filters, i: SearchInput, groep: string): SearchFn<Obj> {
  const counts = yield* withTermCheck(f, (g) => groupCounts(g, groep, i.top));
  const notities = [NOTE_ESTIMATE];
  if (i.bij) notities.push(NOTE_GEO);
  if (groep === "organisatie" && !f.blad && !f.organisatietype) notities.push(NOTE_ORG);
  return { totaal: counts.totaal, groepen: counts.groepen, notities, bron: BRON };
});

export const searchRun = Effect.fn("bekendmakingen.search")(function* (i: SearchInput): SearchFn<Obj> {
  if (i.van && i.tot && i.van > i.tot) return yield* inputError(`van ${i.van} is after tot ${i.tot}`, "Swap the dates.");
  if (i.alleenTitel && !i.zoek) return yield* inputError("alleenTitel needs zoek", "Give the title words in zoek, or drop alleenTitel.");
  const soort = i.soort ? yield* fromPure(() => soortFilter(i.soort as string)) : undefined;
  const [bij, creator] = yield* Effect.all([i.bij ? locateBij(i.bij, i.straalM) : Effect.succeed(undefined), i.organisatie ? resolveCreator(i.organisatie) : Effect.succeed(undefined)], { concurrency: 2 });
  const f = filtersOf(i, soort, creator, bij?.geo);
  return i.groepeerOp ? yield* grouped(f, i, i.groepeerOp) : yield* items(f, i, bij?.rd);
});
