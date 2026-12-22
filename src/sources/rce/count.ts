/** rce_count: protected monuments per gemeente, provincie, function or aard, in one request. */
import { Effect } from "effect";
import { ATTRIBUTION, NATIONAL_NOTE, select, totalOf, type RceError, type RceServices, type Row } from "./client.ts";
import { resolveFilters, type FilterInput } from "./filters.ts";
import { countQuery, type Per } from "./queries.ts";
import { architects } from "./search.ts";
import { provinceName } from "./shape.ts";

export interface CountInput extends FilterInput {
  per: Per;
  top: number;
}

/** What a monument without a value for the group is called. */
const MISSING: Record<Per, string> = { gemeente: "zonderGemeente", provincie: "zonderProvincie", functie: "zonderFunctie", aard: "zonderAard" };

interface Group {
  naam: string;
  aantal: number;
}

function groupsOf(rows: readonly Row[], per: Per): { groups: Group[]; missing: number } {
  const groups: Group[] = [];
  let missing = 0;
  for (const r of rows) {
    if (r.k !== "rij") continue;
    const aantal = Number(r.n ?? 0);
    if (r.a) groups.push({ naam: per === "provincie" ? provinceName(r.a) : r.a, aantal });
    else missing += aantal;
  }
  groups.sort((a, b) => b.aantal - a.aantal || a.naam.localeCompare(b.naam));
  return { groups, missing };
}

export const count = Effect.fn("rce.count")(function* (input: CountInput): Effect.fn.Return<unknown, RceError, RceServices> {
  const applied = yield* resolveFilters(input);
  const rows = yield* select(countQuery(applied.filters, input.per));
  const of = (k: string): number => Number(rows.find((r) => r.k === k)?.n ?? 0);
  const totaal = yield* totalOf(rows, "n");
  const { groups, missing } = groupsOf(rows, input.per);
  const zonderGemeente = of("zonderGemeente");
  const notities = [
    ...(zonderGemeente ? [`${zonderGemeente} of these ${totaal} have no gemeente in the register${input.per === "gemeente" ? " and are in no row" : ""}.`] : []),
    ...(input.per === "functie" ? ["A monument with several original functions counts in each: the rows add up to more than totaal."] : []),
    ...applied.notities,
    NATIONAL_NOTE,
  ];
  return {
    gefilterd: applied.gefilterd,
    per: input.per,
    totaal,
    zonderGemeente,
    ...(input.per !== "gemeente" && missing ? { [MISSING[input.per]]: missing } : {}),
    ...(totaal === 0 ? { melding: "No rijksmonument matches these filters." } : {}),
    groepen: groups.length,
    rows: groups.slice(0, input.top),
    ...architects(rows, "n"),
    notities,
    bron: ATTRIBUTION,
  };
});
