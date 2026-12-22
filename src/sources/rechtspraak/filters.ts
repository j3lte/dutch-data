/**
 * Tool filter input → search parameters (court/area names resolved to URIs), plus an explanation (`filters` in the
 * output) of how every name was resolved, so the model can check it.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { RechtspraakError } from "./client.ts";
import { dateRange } from "./dates.ts";
import { indexInstanties, instanties, bringsOostNederland, existed, existingIn, matchInstantie, matchRechtsgebied, rechtsgebieden, type Instantie, type Rechtsgebied } from "./lists.ts";
import { count, type Zoek } from "./search.ts";
import { splitValues } from "./text.ts";

export interface FilterInput {
  court?: readonly string[] | undefined;
  area?: readonly string[] | undefined;
  type?: "uitspraak" | "conclusie" | undefined;
  date?: string | undefined;
  modified?: string | undefined;
  ljn?: string | undefined;
  includeWithoutText?: boolean | undefined;
  oldestFirst?: boolean | undefined;
}

export interface Filters {
  zoek: Zoek;
  uitleg: Record<string, unknown>;
}

const HR = "http://standaarden.overheid.nl/owms/terms/Hoge_Raad_der_Nederlanden";
const PHR = "http://standaarden.overheid.nl/owms/terms/Parket_bij_de_Hoge_Raad";

function courtLabel(i: Instantie): string {
  return `${i.naam}${i.afkorting ? ` (${i.afkorting})` : ""}${i.eind ? ` [opgeheven ${i.eind}]` : ""}`;
}

function areaLabel(r: Rechtsgebied): string {
  return r.ouder ? `${r.ouder} › ${r.naam}` : `${r.naam} (incl. subgebieden)`;
}

const NOTE_OOST = "Rechtbank Oost-Nederland (januari t/m maart 2013) telt voor heel Oost-Nederland mee, niet alleen voor deze plaats.";

function addLet(f: Filters, note: string): void {
  f.uitleg.let = typeof f.uitleg.let === "string" ? `${f.uitleg.let}. ${note}` : note;
}

/** Courts asked for of which none existed in the period: left out next to others, or a sure 0 when asked alone. */
function absentNote(absent: readonly string[], left: boolean): string {
  return `${absent.map((q) => `"${q}"`).join(", ")} bestond niet in deze periode${left ? " en is niet meegeteld" : ""}: de rechtbanken en hoven zijn in 2013 samengevoegd.`;
}

/**
 * Court names → creator URIs (deduplicated); the labels list every match that existed in the period, in input order.
 */
function courtClause(f: Filters, list: Instantie[], courts: string[], period: [string, string] | undefined): void {
  const idx = indexInstanties(list);
  const asked = courts.map((q) => ({ q, courts: matchInstantie(idx, q, period?.[0] ?? "") }));
  const hits = asked.flatMap((a) => a.courts);
  if (!hits.length) throw inputError(`no current court for "${courts.join(", ")}"`, "See rechtspraak_values (list: \"courts\").");
  const kept = existingIn(hits, period);
  f.zoek.instanties = [...new Set(kept.map((i) => i.id))];
  f.uitleg.instanties = kept.map(courtLabel);
  const absent = asked.filter((a) => a.courts.length > 0 && !a.courts.some((i) => existed(i, period))).map((a) => a.q);
  if (absent.length > 0) addLet(f, absentNote(absent, absent.length < courts.length));
  if (courts.some(bringsOostNederland) && kept.some((i) => i.afkorting === "RBONE")) addLet(f, NOTE_OOST);
}

function areaClause(f: Filters, list: Rechtsgebied[], areas: string[]): void {
  const hits = areas.map((q) => matchRechtsgebied(list, q));
  f.zoek.rechtsgebieden = [...new Set(hits.map((r) => r.id))];
  f.uitleg.rechtsgebieden = hits.map(areaLabel);
}

function typeClause(f: Filters, input: FilterInput): void {
  if (!input.type) return;
  f.zoek.type = input.type === "uitspraak" ? "Uitspraak" : "Conclusie";
  f.uitleg.type = f.zoek.type;
}

/** Conclusies are written by the Parket bij de Hoge Raad (PHR), not the Hoge Raad itself. */
function parketClause(f: Filters): void {
  const z = f.zoek;
  if (z.type !== "Conclusie" || !z.instanties?.includes(HR)) return;
  z.instanties = [...new Set(z.instanties.map((u) => (u === HR ? PHR : u)))];
  addLet(f, "conclusies bij de Hoge Raad komen van het Parket (PHR): instantie aangepast");
}

function dateClause(f: Filters, input: FilterInput): void {
  if (!input.date) return;
  f.zoek.datum = dateRange(input.date);
  f.uitleg.uitspraakdatum = f.zoek.datum.join(" t/m ");
}

/** Without `..` the value means "since": only the lower bound is sent (a modified date can lie in the future). */
function modifiedClause(f: Filters, input: FilterInput): void {
  const g = input.modified;
  if (!g) return;
  const gewijzigd: [string] | [string, string] = g.includes("..") ? dateRange(g) : [dateRange(g)[0]];
  f.zoek.gewijzigd = gewijzigd;
  f.uitleg.gewijzigd = gewijzigd.join(" t/m ") + (gewijzigd[1] ? "" : " t/m nu");
}

function ljnClause(f: Filters, input: FilterInput): void {
  if (!input.ljn) return;
  const ljn = input.ljn.trim().toUpperCase();
  f.zoek.ljn = ljn;
  f.uitleg.ljn = ljn;
}

/** The clauses that need no value list, in `uitleg` order (the parket clause needs the type and courts first). */
const INPUT_CLAUSES: readonly ((f: Filters, input: FilterInput) => void)[] = [typeClause, parketClause, dateClause, modifiedClause, ljnClause];

type FilterEffectFn<A> = Effect.fn.Return<A, RechtspraakError | ToolInputError, Upstream | Cache>;

/** The filters from the (already loaded) value lists and the input; throws ToolInputError for an unknown name or date. */
function applyClauses(input: FilterInput, courts: string[], areas: string[], instList: Instantie[] | undefined, rgList: Rechtsgebied[] | undefined): Filters {
  const f: Filters = { zoek: { alleenDoc: !input.includeWithoutText, sort: input.oldestFirst ? "ASC" : "DESC" }, uitleg: {} };
  if (instList) courtClause(f, instList, courts, input.date ? dateRange(input.date) : undefined);
  if (rgList) areaClause(f, rgList, areas);
  for (const clause of INPUT_CLAUSES) clause(f, input);
  f.uitleg.alleenMetTekst = Boolean(f.zoek.alleenDoc);
  return f;
}

export const buildFilters = Effect.fn("rechtspraak.buildFilters")(function* (input: FilterInput): FilterEffectFn<Filters> {
  const courts = splitValues(input.court);
  const areas = splitValues(input.area);
  // both lists are cached for 30 days; on a cold cache they load in parallel
  const [instList, rgList] = yield* Effect.all([courts.length ? instanties() : Effect.succeed(undefined), areas.length ? rechtsgebieden() : Effect.succeed(undefined)], {
    concurrency: "unbounded",
  });
  return yield* fromPure(() => applyClauses(input, courts, areas, instList, rgList));
});

/**
 * 0 hits with return=DOC: count without it (1 request). Tuchtrecht, for one, is indexed without text here (the text
 * is on tuchtrecht.overheid.nl).
 */
export const withoutTextNote = Effect.fn("rechtspraak.withoutTextNote")(function* (f: Filters, totaal: number): Effect.fn.Return<{ let?: string }, RechtspraakError | ToolInputError, Upstream | Cache> {
  if (totaal !== 0 || !f.zoek.alleenDoc) return {};
  const n = yield* count({ ...f.zoek, alleenDoc: false });
  return n
    ? { let: `${n} ECLI's zonder tekst op rechtspraak.nl (bv. tuchtrecht: tekst op tuchtrecht.overheid.nl, url in het document). Herhaal met includeWithoutText: true.` }
    : {};
});
