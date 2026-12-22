/**
 * The register's own value lists and typed values against them. Place names are cached a day (gemeenten merge on
 * 1 January), the function thesaurus a month.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { closest, fold } from "../../lib/closest.ts";
import { officialProvince, PROVINCIES } from "../../lib/provinces.ts";
import { locate, reverseAt } from "../shared/pdok.ts";
import { LIST_TTL_S, PDOK_CALLER, select, type RceError, type RceServices, type Row } from "./client.ts";
import { matchFunctions, type Concept, type FunctionMatch } from "./functions.ts";
import { matchPlace, type PlaceMatch } from "./places.ts";
import { LISTS } from "./queries.ts";
import { conceptRef } from "./sparql.ts";

const rowsOf = Effect.fn("rce.rowsOf")(function* (query: string): Effect.fn.Return<Row[], RceError, RceServices> {
  return yield* select(query, { required: true });
});

function namesOf(rows: readonly Row[]): string[] {
  return [...new Set(rows.flatMap((r) => (r.a ? [r.a] : [])))];
}

/** A place PDOK knows under this name, and the gemeente it lies in: a village or an old gemeente. */
const whereIs = Effect.fn("rce.whereIs")(function* (input: string): Effect.fn.Return<string | undefined, never, RceServices> {
  const found = Effect.gen(function* () {
    const at = yield* locate(PDOK_CALLER, input);
    // a look-alike would point to the wrong gemeente
    if (at.benadering) return undefined;
    const [area] = yield* reverseAt(PDOK_CALLER, at, ["gemeente"], { distance: 0, rows: 1, fl: "gemeentenaam" });
    const gemeente = area?.gemeentenaam;
    return typeof gemeente === "string" ? `PDOK finds "${at.naam}" in gemeente ${gemeente}: give gemeente="${gemeente}" (that is the whole gemeente).` : undefined;
  });
  return yield* found.pipe(Effect.orElseSucceed(() => undefined));
});

function provinceNamed(input: string): string | undefined {
  const key = fold(input);
  return PROVINCIES.find((p) => fold(p) === key || fold(officialProvince(p)) === key);
}

const unknownPlace = Effect.fn("rce.unknownPlace")(function* (what: "gemeente" | "woonplaats", input: string, all: readonly string[]): Effect.fn.Return<never, ToolInputError, RceServices> {
  const near = closest(input, all, { max: 5 });
  const province = provinceNamed(input);
  const found = province ? `"${input}" is a province: use provincie="${province}".` : yield* whereIs(input);
  const other = what === "gemeente" ? "Give a current gemeente." : "Some places are only listed under their gemeente: try gemeente.";
  const hints = [...(near.length ? [`Did you mean: ${near.join("; ")}?`] : []), found ?? other];
  return yield* inputError(`no rijksmonumenten under ${what} "${input}"`, hints.join(" "));
});

type Named = Extract<PlaceMatch, { names: string[] }>;

const resolvePlace = Effect.fn("rce.resolvePlace")(function* (what: "gemeente" | "woonplaats", input: string, all: readonly string[]): Effect.fn.Return<Named, ToolInputError, RceServices> {
  const m = matchPlace(input, all);
  if (!m) return yield* unknownPlace(what, input, all);
  if ("ambiguous" in m) return yield* inputError(`more than one ${what} is called "${input}"`, `Give one of: ${m.ambiguous.join("; ")}`);
  if ("unfit" in m) return yield* inputError(`no ${what} "${input}": the province fits none of that name`, `Give one of: ${m.unfit.join("; ")}. Or give the name without it and add provincie.`);
  return m;
});

export const resolveGemeente = Effect.fn("rce.resolveGemeente")(function* (input: string): Effect.fn.Return<Named, RceError, RceServices> {
  return yield* resolvePlace("gemeente", input, namesOf(yield* rowsOf(LISTS.gemeenten)));
});

export interface Woonplaats extends Named {
  /** The gemeenten the woonplaats lies in, each with its number of monuments there, most first. */
  gemeenten: [string, number][];
  /** Monuments of the woonplaats that have no gemeente in the register. */
  zonderGemeente: number;
}

/** Monuments of these woonplaats names that have no gemeente. */
function withoutGemeente(rows: readonly Row[], names: readonly string[]): number {
  const wanted = new Set(names);
  return rows.reduce((sum, r) => (r.a && !r.b && wanted.has(r.a) ? sum + Number(r.n ?? 0) : sum), 0);
}

/** Monuments per gemeente over these woonplaats names. */
function gemeentenOf(rows: readonly Row[], names: readonly string[]): [string, number][] {
  const wanted = new Set(names);
  const out = new Map<string, number>();
  for (const r of rows) if (r.a && r.b && wanted.has(r.a)) out.set(r.b, (out.get(r.b) ?? 0) + Number(r.n ?? 0));
  return [...out].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export const resolveWoonplaats = Effect.fn("rce.resolveWoonplaats")(function* (input: string): Effect.fn.Return<Woonplaats, RceError, RceServices> {
  const rows = yield* rowsOf(LISTS.woonplaatsen);
  const m = yield* resolvePlace("woonplaats", input, namesOf(rows));
  return { ...m, gemeenten: gemeentenOf(rows, m.names), zonderGemeente: withoutGemeente(rows, m.names) };
});

const concepts = Effect.fn("rce.concepts")(function* (): Effect.fn.Return<Concept[], RceError, RceServices> {
  const rows = yield* select(LISTS.functies, { ttlSeconds: LIST_TTL_S, required: true });
  // one row per language of a label: the first of each concept
  const out = new Map<string, Concept>();
  for (const r of rows) {
    const id = conceptRef(r.c ?? "");
    if (id && r.label && !out.has(id)) out.set(id, { id, label: r.label, parent: conceptRef(r.b ?? "") ?? null });
  }
  return [...out.values()];
});

export const resolveFunctie = Effect.fn("rce.resolveFunctie")(function* (input: string): Effect.fn.Return<FunctionMatch, RceError, RceServices> {
  const all = yield* concepts();
  const found = matchFunctions(input, all);
  if (found) return found;
  const near = closest(input, [...new Set(all.map((c) => c.label.trim()))], { max: 6 });
  const words = near.length ? `Did you mean: ${near.join("; ")}?` : "Give one Dutch word such as molen, kerk, boerderij, kasteel, woonhuis, brug, school.";
  return yield* inputError(`no function matches "${input}"`, `${words} Or search the word in names and descriptions with tekst (hunebed).`);
});
