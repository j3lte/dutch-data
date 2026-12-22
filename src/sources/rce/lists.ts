/** The register's own value lists (gemeenten, woonplaatsen, functions), cached a month, and typed values against them. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { closest } from "../../lib/closest.ts";
import { locate } from "../shared/pdok.ts";
import { LIST_TTL_S, PDOK_CALLER, select, type RceError, type RceServices } from "./client.ts";
import { matchFunctions, type Concept, type FunctionMatch } from "./functions.ts";
import { matchPlace, type PlaceMatch } from "./places.ts";
import { LISTS } from "./queries.ts";
import { conceptRef } from "./sparql.ts";

const names = Effect.fn("rce.names")(function* (query: string): Effect.fn.Return<string[], RceError, RceServices> {
  const rows = yield* select(query, LIST_TTL_S, true);
  return rows.flatMap((r) => (r.a ? [r.a] : []));
});

/** A name that is no gemeente or woonplaats may still be a village or an old gemeente: PDOK says where it lies. */
const whereIs = Effect.fn("rce.whereIs")(function* (input: string): Effect.fn.Return<string | undefined, never, RceServices> {
  return yield* locate(PDOK_CALLER, input).pipe(
    Effect.map((l) => l.naam),
    Effect.orElseSucceed(() => undefined),
  );
});

const unknownPlace = Effect.fn("rce.unknownPlace")(function* (what: "gemeente" | "woonplaats", input: string, all: readonly string[]): Effect.fn.Return<never, ToolInputError, RceServices> {
  const near = closest(input, all, { max: 5 });
  const found = yield* whereIs(input);
  const hints = [
    ...(near.length ? [`Did you mean: ${near.join("; ")}?`] : []),
    ...(found ? [`PDOK finds "${found}": give the gemeente or woonplaats it is in.`] : []),
    what === "gemeente" ? "Give a current gemeente; a village or former gemeente goes in woonplaats." : "Some places are only listed under their gemeente: try gemeente.",
  ];
  return yield* inputError(`no rijksmonumenten under ${what} "${input}"`, hints.join(" "));
});

const resolvePlace = Effect.fn("rce.resolvePlace")(function* (what: "gemeente" | "woonplaats", input: string): Effect.fn.Return<Extract<PlaceMatch, { names: string[] }>, RceError, RceServices> {
  const all = yield* names(what === "gemeente" ? LISTS.gemeenten : LISTS.woonplaatsen);
  const m = matchPlace(input, all);
  if (!m) return yield* unknownPlace(what, input, all);
  if ("ambiguous" in m) return yield* inputError(`more than one ${what} is called "${input}"`, `Give one of: ${m.ambiguous.join("; ")}`);
  return m;
});

export function resolveGemeente(input: string) {
  return resolvePlace("gemeente", input);
}

export function resolveWoonplaats(input: string) {
  return resolvePlace("woonplaats", input);
}

const concepts = Effect.fn("rce.concepts")(function* (): Effect.fn.Return<Concept[], RceError, RceServices> {
  const rows = yield* select(LISTS.functies, LIST_TTL_S, true);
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
  return yield* inputError(`no function matches "${input}"`, near.length ? `Did you mean: ${near.join("; ")}?` : "Give one Dutch word such as molen, kerk, boerderij, kasteel, woonhuis, brug, school.");
});
