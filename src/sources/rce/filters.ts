/** Tool input → checked filters, what was understood of them, and the caveats that change how to read the answer. */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import type { Provincie } from "../../lib/provinces.ts";
import type { RceError, RceServices } from "./client.ts";
import { resolveFunctie, resolveGemeente, resolveWoonplaats } from "./lists.ts";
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
}

export function hasFilter(f: Filters): boolean {
  return Object.keys(f).length > 0;
}

const YEAR_NOTE =
  "bouwjaar: only monuments with a dated construction event in the register can match (about a quarter of the monuments, on the first year of the period); undated ones are left out, so this is not a full count.";
const ARCHITECT_NOTE =
  "architect is matched as text in the name of a person with the architect role; only about one monument in ten has one, so also search the name with tekst.";

function words(field: string, value: string | undefined): Effect.Effect<string[] | undefined, ReturnType<typeof inputError>> {
  if (value === undefined) return Effect.succeed(undefined);
  const out = textTerms(value);
  if (!out.length) return Effect.fail(inputError(`${field} holds no word to search for`, "Give one or more words."));
  if (out.length > MAX_TERMS) return Effect.fail(inputError(`${field} has ${out.length} words, more than the register can search at once`, `Use at most ${MAX_TERMS}, or put a phrase in quotes ("art nouveau").`));
  return Effect.succeed(out);
}

/**
 * An architect of several words that matched nothing, on the longest word only: the register writes "Rietveld, G.Th.",
 * not "Gerrit Rietveld". Of equal lengths the last one, where the surname usually is.
 */
export function surnameOnly(applied: Applied): Applied | undefined {
  const asked = applied.filters.architect;
  if (!asked || asked.length < 2) return undefined;
  const word = asked.reduce((best, w) => (w.length >= best.length ? w : best));
  const note = `No monument matches all of "${asked.join(" ")}" as architect: this answer is for "${word}" only, which can include others of that name.`;
  return {
    filters: { ...applied.filters, architect: [word] },
    gefilterd: { ...applied.gefilterd, architect: word },
    notities: [...applied.notities, note],
  };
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
  return { filters: { gemeenten: m.names }, gefilterd: { gemeente: m.names.join("; ") } };
});

const woonplaatsPart = Effect.fn("rce.woonplaatsPart")(function* (input: string | undefined, gemeente: boolean): Effect.fn.Return<Partial<Applied>, RceError, RceServices> {
  if (input === undefined) return {};
  const m = yield* resolveWoonplaats(input);
  const notities = m.also?.length ? [`Not included, other woonplaats names: ${m.also.join("; ")}.`] : [];
  if (!gemeente && m.gemeenten.length > 1) {
    const each = m.gemeenten.map(([name, n]) => `${name} ${n}`).join(", ");
    notities.push(`${m.names[0]} lies in more than one gemeente, all counted here; monuments per gemeente before other filters: ${each}. Add gemeente for one of them.`);
  }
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
  const resolved = yield* Effect.all([gemeentePart(input.gemeente), woonplaatsPart(input.woonplaats, input.gemeente !== undefined), functiePart(input.functie)], { concurrency: 3 });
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
