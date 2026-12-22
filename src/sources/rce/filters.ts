/** Tool input → checked filters, what was understood of them, and the caveats that change how to read the answer. */
import { Clock, Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import type { Provincie } from "../../lib/provinces.ts";
import type { RceError, RceServices } from "./client.ts";
import { resolveFunctie, resolveGemeente, resolveWoonplaats, type Woonplaats } from "./lists.ts";
import type { Aard, Filters } from "./queries.ts";
import { MAX_TERMS, textTerms } from "./sparql.ts";

export interface FilterInput {
  gemeente?: string;
  woonplaats?: string;
  provincie?: Provincie;
  functie?: string;
  tekst?: string;
  architect?: string;
  bouwjaarVan?: number;
  bouwjaarTot?: number;
  aard?: Aard;
}

export interface Applied {
  filters: Filters;
  /** For the answer: the filters as understood. */
  gefilterd: Record<string, unknown>;
  notities: string[];
  /** architect as typed: its commas and word order say which word is the surname. */
  architectAsked?: string;
}

export function hasFilter(f: Filters): boolean {
  return Object.keys(f).length > 0;
}

const YEAR_NOTE =
  "bouwjaar: only monuments with a dated construction event in the register can match (about a quarter of the monuments, on the first year of the period); undated ones are left out, so this is not a full count.";
const ARCHITECT_NOTE =
  "architect is matched as text in the name of a person with the architect role; only about one monument in ten has one, so also search the name with tekst.";

function tooMany(field: string, count: number): ReturnType<typeof inputError> {
  return inputError(`${field} has ${count} words, more than the register can search at once`, `Use at most ${MAX_TERMS}, or put a phrase in quotes ("art nouveau").`);
}

function words(field: string, value: string | undefined): Effect.Effect<string[] | undefined, ReturnType<typeof inputError>> {
  if (value === undefined) return Effect.succeed(undefined);
  const out = textTerms(value);
  if (!out.length) return Effect.fail(inputError(`${field} holds no word to search for`, "Give one or more words."));
  if (out.length > MAX_TERMS) return Effect.fail(tooMany(field, out.length));
  return Effect.succeed(out);
}

/** Initials ("j.", "g.th.", "p") and suffixes: never the surname. */
const INITIAL_OR_SUFFIX = /\.|^.$|^(?:jr|sr|zn)$/;
/** Between words, also where an initial is written against the name ("j.j.p.oud"). */
const WORD_BREAK = / |(?<=\.)/;

/** The surname in a typed architect: what stands before a comma, else the last word that is no initial or suffix. */
export function surnameOf(input: string): string[] {
  const comma = input.indexOf(",");
  const words = textTerms(comma < 0 ? input : input.slice(0, comma))
    .flatMap((t) => t.split(WORD_BREAK))
    .filter((w) => w !== "" && !INITIAL_OR_SUFFIX.test(w));
  return comma < 0 ? words.slice(-1) : words;
}

/** A second search fits the tool's 60 seconds only after a first one this quick (its own worst case is 41 s). */
const RETRY_WITHIN_MS = 10_000;

export interface Retry {
  applied: Applied;
  /** Search again with these filters; false when only the note is new. */
  again: boolean;
}

/**
 * What to do when an architect of several words matched nothing: the surname alone, since the register writes
 * "Rietveld, G.Th.", not "Gerrit Rietveld". After a slow first search it is only suggested.
 */
export const surnameOnly = Effect.fn("rce.surnameOnly")(function* (applied: Applied, startedMs: number): Effect.fn.Return<Retry | undefined> {
  const asked = applied.filters.architect;
  const surname = surnameOf(applied.architectAsked ?? "");
  const word = surname.join(" ");
  if (!asked || !word || word === asked.join(" ")) return undefined;
  const miss = `No monument matches all of "${asked.join(" ")}" as architect with these filters`;
  if ((yield* Clock.currentTimeMillis) - startedMs > RETRY_WITHIN_MS) {
    return { applied: { ...applied, notities: [...applied.notities, `${miss}; try the surname alone: architect="${word}".`] }, again: false };
  }
  return {
    applied: {
      ...applied,
      filters: { ...applied.filters, architect: surname, architectWordStart: true },
      gefilterd: { ...applied.gefilterd, architect: word },
      notities: [...applied.notities, `${miss}: this answer is for "${word}" only, which can include others of that name.`],
    },
    again: true,
  };
});

function years(from: number | undefined, to: number | undefined): Partial<Applied> {
  if (from === undefined && to === undefined) return {};
  return {
    filters: { ...(from === undefined ? {} : { jaarVan: from }), ...(to === undefined ? {} : { jaarTot: to }) },
    gefilterd: { bouwjaar: `${from ?? ""}-${to ?? ""}` },
    notities: [YEAR_NOTE],
  };
}

const gemeentePart = Effect.fn("rce.gemeentePart")(function* (input: string | undefined): Effect.fn.Return<Partial<Applied>, RceError, RceServices> {
  if (input === undefined) return {};
  const m = yield* resolveGemeente(input);
  return { filters: { gemeenten: m.names }, gefilterd: { gemeente: m.names.join("; ") } };
});

/** A woonplaats in more than one gemeente; a share under 1 % is a slip in the register, not a second place. */
function splitNote({ names, gemeenten, zonderGemeente }: Woonplaats): string[] {
  const total = gemeenten.reduce((sum, [, n]) => sum + n, zonderGemeente);
  const shown = gemeenten.filter(([, n]) => n * 100 >= total);
  if (shown.length < 2) return [];
  const each = shown.map(([name, n]) => `${name} ${n}`).join(", ");
  const without = zonderGemeente ? `; ${zonderGemeente} without a gemeente` : "";
  return [`${names[0]} lies in more than one gemeente, all counted here; monuments per gemeente before other filters: ${each}${without}. Add gemeente for one of them.`];
}

const woonplaatsPart = Effect.fn("rce.woonplaatsPart")(function* (input: string | undefined, gemeente: boolean): Effect.fn.Return<Partial<Applied>, RceError, RceServices> {
  if (input === undefined) return {};
  const m = yield* resolveWoonplaats(input);
  const notities = m.also?.length ? [`Not included, other woonplaats names: ${m.also.join("; ")}.`] : [];
  if (!gemeente) notities.push(...splitNote(m));
  return { filters: { woonplaatsen: m.names }, gefilterd: { woonplaats: m.names.join("; ") }, notities };
});

const functiePart = Effect.fn("rce.functiePart")(function* (input: string | undefined): Effect.fn.Return<Partial<Applied>, RceError, RceServices> {
  if (input === undefined) return {};
  const m = yield* resolveFunctie(input);
  const notities = m.notCounted.length ? [`Not counted: the category ${m.notCounted.join("; ")} (give it as functie to count it with its parts).`] : [];
  return { filters: { functies: m.ids }, gefilterd: { functies: m.labels }, notities: ["functie is the original function.", ...notities] };
});

function plainParts(input: FilterInput): Partial<Applied> {
  const out = { ...(input.provincie ? { provincie: input.provincie } : {}), ...(input.aard ? { aard: input.aard } : {}) };
  return { filters: out, gefilterd: out };
}

export const resolveFilters = Effect.fn("rce.resolveFilters")(function* (input: FilterInput): Effect.fn.Return<Applied, RceError, RceServices> {
  const { bouwjaarVan: from, bouwjaarTot: to } = input;
  if (from !== undefined && to !== undefined && from > to) return yield* inputError("bouwjaarVan is after bouwjaarTot", "Swap the two years.");
  const tekst = yield* words("tekst", input.tekst);
  const architect = yield* words("architect", input.architect);
  const together = (tekst?.length ?? 0) + (architect?.length ?? 0);
  if (together > MAX_TERMS) return yield* tooMany("tekst and architect together", together);
  const resolved = yield* Effect.all([gemeentePart(input.gemeente), woonplaatsPart(input.woonplaats, input.gemeente !== undefined), functiePart(input.functie)], { concurrency: 3 });
  const parts: Partial<Applied>[] = [
    plainParts(input),
    ...resolved,
    years(from, to),
    tekst ? { filters: { words: tekst }, gefilterd: { tekst: tekst.map((t) => (t.includes(" ") ? `"${t}"` : t)).join(" ") } } : {},
    architect ? { filters: { architect }, gefilterd: { architect: architect.join(" ") }, notities: [ARCHITECT_NOTE] } : {},
  ];
  const out: Applied = { filters: {}, gefilterd: {}, notities: [], ...(input.architect === undefined ? {} : { architectAsked: input.architect }) };
  for (const p of parts) {
    Object.assign(out.filters, p.filters);
    Object.assign(out.gefilterd, p.gefilterd);
    out.notities.push(...(p.notities ?? []));
  }
  return out;
});
