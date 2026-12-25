/** rce_count: protected monuments per gemeente, provincie, function or aard, in one request. */
import { Clock, Effect } from "effect";
import { UpstreamError } from "../../core/errors.ts";
import { ATTRIBUTION, eachOnce, NATIONAL_NOTE, select, SOURCE, totalOf, type RceError, type RceServices, type Row } from "./client.ts";
import { resolveFilters, surnameOnly, type Applied, type FilterInput } from "./filters.ts";
import { countQuery, type Per } from "./queries.ts";
import { architects } from "./search.ts";
import { provinceName } from "./shape.ts";

export interface CountInput extends FilterInput {
  per: Per;
  top: number;
}

/** What a monument without a value for the group is called. */
const MISSING: Record<Per, string> = { gemeente: "zonderGemeente", provincie: "zonderProvincie", functie: "zonderFunctie", aard: "zonderAard" };

/** The name of a row's group as answered. */
function groupName(a: string | undefined, per: Per): string {
  if (!a) return MISSING[per];
  return per === "provincie" ? provinceName(a) : a;
}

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
    if (r.a) groups.push({ naam: groupName(r.a, per), aantal });
    else missing += aantal;
  }
  groups.sort((a, b) => b.aantal - a.aantal || a.naam.localeCompare(b.naam));
  return { groups, missing };
}

/** Every monument is in at least one row, so rows that add up to less than the total miss some. */
function allCounted(rows: readonly Row[], totaal: number): Effect.Effect<void, UpstreamError> {
  const sum = rows.reduce((n, r) => (r.k === "rij" ? n + Number(r.n ?? 0) : n), 0);
  if (sum >= totaal) return Effect.void;
  return Effect.fail(new UpstreamError({ source: SOURCE, status: 200, reason: "status", message: `the register answered groups of ${sum} monuments for a total of ${totaal}; try other filters` }));
}

const counted = Effect.fn("rce.counted")(function* (applied: Applied, per: Per): Effect.fn.Return<{ rows: Row[]; totaal: number }, RceError, RceServices> {
  const check = (rows: readonly Row[]) =>
    eachOnce(rows, (r) => (r.k === "rij" ? groupName(r.a, per) : (r.a ?? r.k ?? ""))).pipe(
      Effect.andThen(totalOf(rows, "n")),
      Effect.flatMap((n) => allCounted(rows, n)),
    );
  const rows = yield* select(countQuery(applied.filters, per), { narrow: "Add a filter or choose another per.", check });
  return { rows, totaal: yield* totalOf(rows, "n") };
});

export const count = Effect.fn("rce.count")(function* (input: CountInput): Effect.fn.Return<unknown, RceError, RceServices> {
  const started = yield* Clock.currentTimeMillis;
  let applied = yield* resolveFilters(input);
  let { rows, totaal } = yield* counted(applied, input.per);
  const retry = totaal === 0 ? yield* surnameOnly(applied, started) : undefined;
  if (retry) {
    applied = retry.applied;
    if (retry.again) ({ rows, totaal } = yield* counted(applied, input.per));
  }
  const of = (k: string): number => Number(rows.find((r) => r.k === k)?.n ?? 0);
  const { groups, missing } = groupsOf(rows, input.per);
  const zonderGemeente = of("zonderGemeente");
  const found = architects(rows, "n");
  const notities = [
    ...(zonderGemeente ? [`${zonderGemeente} of these ${totaal} have no gemeente in the register${input.per === "gemeente" ? " and are in no row" : ""}.`] : []),
    ...(input.per === "functie" ? ["A monument with several original functions counts in each: the rows add up to more than totaal."] : []),
    ...applied.notities,
    ...found.notities,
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
    ...found.fields,
    notities,
    bron: ATTRIBUTION,
  };
});
