/** Tool input → checked filters, what was understood of them, and the caveats that change how to read the answer. */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import type { Provincie } from "../../lib/provinces.ts";
import type { RceError, RceServices } from "./client.ts";
import { resolveFunctie, resolveGemeente, resolveWoonplaats } from "./lists.ts";
import type { Aard, Filters } from "./queries.ts";
import { textTerms } from "./sparql.ts";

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
}

export function hasFilter(f: Filters): boolean {
  return Object.keys(f).length > 0;
}

const YEAR_NOTE =
  "bouwjaar: only monuments with a dated construction event in the register can match (about 16 500 of 63 000, on the first year of the period); undated ones are left out, so this is not a full count.";
const GEMEENTE_NOTE = "A few hundred monuments have no gemeente in the register and cannot match a gemeente.";
const ARCHITECT_NOTE = "architect is matched as text in the name of a person with the architect role; `architecten` shows who matched.";

function words(field: string, value: string | undefined): Effect.Effect<string[] | undefined, ReturnType<typeof inputError>> {
  if (value === undefined) return Effect.succeed(undefined);
  const out = textTerms(value);
  return out.length ? Effect.succeed(out) : Effect.fail(inputError(`${field} holds no word to search for`, "Give one or more words."));
}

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
  return { filters: { gemeenten: m.names }, gefilterd: { gemeente: m.names.join("; ") }, notities: [GEMEENTE_NOTE] };
});

const woonplaatsPart = Effect.fn("rce.woonplaatsPart")(function* (input: string | undefined): Effect.fn.Return<Partial<Applied>, RceError, RceServices> {
  if (input === undefined) return {};
  const m = yield* resolveWoonplaats(input);
  const notities = m.also?.length ? [`Not included, other woonplaats names: ${m.also.join("; ")}.`] : [];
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
  const resolved = yield* Effect.all([gemeentePart(input.gemeente), woonplaatsPart(input.woonplaats), functiePart(input.functie)], { concurrency: 3 });
  const parts: Partial<Applied>[] = [
    plainParts(input),
    ...resolved,
    years(from, to),
    tekst ? { filters: { words: tekst }, gefilterd: { tekst: tekst.map((t) => (t.includes(" ") ? `"${t}"` : t)).join(" ") } } : {},
    architect ? { filters: { architect }, gefilterd: { architect: architect.join(" ") }, notities: [ARCHITECT_NOTE] } : {},
  ];
  const out: Applied = { filters: {}, gefilterd: {}, notities: [] };
  for (const p of parts) {
    Object.assign(out.filters, p.filters);
    Object.assign(out.gefilterd, p.gefilterd);
    out.notities.push(...(p.notities ?? []));
  }
  return out;
});
