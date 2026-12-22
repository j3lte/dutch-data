/**
 * rce_search: monuments that pass the filters, by register number; near a point by distance. The radius search asks
 * the endpoint for one point per monument in the bounding box, measures the distance here, then fetches the nearest.
 */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { boxAround, metres } from "../../lib/geo.ts";
import { locate, type Loc } from "../shared/pdok.ts";
import { ATTRIBUTION, NATIONAL_NOTE, PDOK_CALLER, select, totalOf, type RceError, type RceServices, type Row } from "./client.ts";
import { hasFilter, resolveFilters, surnameOnly, type Applied, type FilterInput } from "./filters.ts";
import { boxQuery, searchQuery, SHOWN_ARCHITECTS, shortQuery } from "./queries.ts";
import { byMonument, listRow, pointOf, type ListRow } from "./shape.ts";
import { monumentNumber } from "./sparql.ts";

export interface SearchInput extends FilterInput {
  bij?: string;
  straalM: number;
  limit: number;
}

const AREA_TYPES: ReadonlySet<string> = new Set(["gemeente", "woonplaats", "provincie", "wijk", "buurt"]);
const FILTER_HINT = "Give at least one of gemeente, woonplaats, provincie, bij, functie, tekst, architect, bouwjaarVan/bouwjaarTot or aard.";

const GEMEENTE_NOTE = "A few hundred monuments have no gemeente in the register and cannot match a gemeente.";

export interface Architects {
  fields: { architecten?: { naam: string; aantal: number }[] };
  notities: string[];
}

export function architects(rows: readonly Row[], count: "b" | "n"): Architects {
  const found = rows.filter((r) => r.k === "architect" && r.a).map((r) => ({ naam: r.a as string, aantal: Number(r[count]) }));
  if (!found.length) return { fields: {}, notities: [] };
  found.sort((a, b) => b.aantal - a.aantal);
  const more = found.length > SHOWN_ARCHITECTS ? ` Only the ${SHOWN_ARCHITECTS} architects with the most monuments are listed.` : "";
  return { fields: { architecten: found.slice(0, SHOWN_ARCHITECTS) }, notities: [`\`architecten\` shows who matched.${more}`] };
}

/** The filters as answered, with what is said about a gemeente filter in a list. */
function listNotes(applied: Applied): string[] {
  return [...(applied.filters.gemeenten ? [GEMEENTE_NOTE] : []), ...applied.notities];
}

function rowsOf(rows: readonly Row[], numbers: readonly string[]): ListRow[] {
  const found = byMonument(rows);
  return numbers.flatMap((n) => {
    const facts = found.get(n);
    return facts ? [listRow(n, facts)] : [];
  });
}

/** The list rows of these monuments, in this order. */
const fetchRows = Effect.fn("rce.fetchRows")(function* (numbers: readonly string[]): Effect.fn.Return<ListRow[], RceError, RceServices> {
  return numbers.length ? rowsOf(yield* select(shortQuery(numbers)), numbers) : [];
});

function answer(applied: Applied, totaal: number, rows: unknown[], extra: Record<string, unknown> = {}, notities: string[] = []) {
  return {
    gefilterd: applied.gefilterd,
    ...extra,
    totaal,
    ...(totaal > rows.length ? { getoond: rows.length } : {}),
    ...(totaal === 0 ? { melding: "No rijksmonument matches these filters." } : {}),
    rows,
    notities: [...listNotes(applied), ...notities, NATIONAL_NOTE],
    bron: ATTRIBUTION,
  };
}

const page = Effect.fn("rce.page")(function* (applied: Applied, limit: number): Effect.fn.Return<{ rows: Row[]; totaal: number }, RceError, RceServices> {
  const rows = yield* select(searchQuery(applied.filters, limit), { narrow: "Please narrow the filters or lower limit." });
  return { rows, totaal: yield* totalOf(rows, "a") };
});

const listed = Effect.fn("rce.listed")(function* (asked: Applied, limit: number): Effect.fn.Return<unknown, RceError, RceServices> {
  if (!hasFilter(asked.filters)) return yield* inputError("no filter given", FILTER_HINT);
  let applied = asked;
  let { rows, totaal } = yield* page(applied, limit);
  const surname = totaal === 0 ? surnameOnly(applied) : undefined;
  if (surname) {
    applied = surname;
    ({ rows, totaal } = yield* page(applied, limit));
  }
  const numbers = rows.flatMap((r) => (r.k === "nr" && r.a && monumentNumber(r.a) ? [r.a] : [])).sort((a, b) => Number(a) - Number(b));
  const found = architects(rows, "b");
  return answer(applied, totaal, yield* fetchRows(numbers), found.fields, found.notities);
});

const centre = Effect.fn("rce.centre")(function* (bij: string): Effect.fn.Return<Loc, RceError, RceServices> {
  const at = yield* locate(PDOK_CALLER, bij);
  if (AREA_TYPES.has(at.type)) return yield* inputError(`"${bij}" is a ${at.type} (${at.naam}), not a point`, "For bij give an address, postcode + number or a coordinate; for a whole place use gemeente or woonplaats.");
  return at;
});

/** [number, whole metres] of the monuments within the radius, nearest first. */
function within(rows: readonly Row[], at: Loc, radiusM: number): [string, number][] {
  const out: [string, number][] = [];
  for (const r of rows) {
    const p = pointOf(r.a);
    if (!r.nr || !p) continue;
    const d = metres(at, p);
    if (d <= radiusM) out.push([r.nr, d]);
  }
  return out.sort((a, b) => a[1] - b[1] || Number(a[0]) - Number(b[0])).map(([nr, d]) => [nr, Math.round(d)]);
}

const inCircle = Effect.fn("rce.inCircle")(function* (applied: Applied, at: Loc, radiusM: number): Effect.fn.Return<[string, number][], RceError, RceServices> {
  return within(yield* select(boxQuery(applied.filters, boxAround(at, radiusM)), { narrow: "Lower straalM or add a filter." }), at, radiusM);
});

const near = Effect.fn("rce.near")(function* (asked: Applied, bij: string, input: SearchInput): Effect.fn.Return<unknown, RceError, RceServices> {
  const at = yield* centre(bij);
  let applied = asked;
  let all = yield* inCircle(applied, at, input.straalM);
  const surname = all.length === 0 ? surnameOnly(applied) : undefined;
  if (surname) {
    applied = surname;
    all = yield* inCircle(applied, at, input.straalM);
  }
  const shown = new Map(all.slice(0, input.limit));
  const notities = [
    "Distances are to the monument's point; the few monuments without a point are not found by a radius.",
    ...applied.notities,
  ];
  return answer(
    { ...applied, gefilterd: { ...applied.gefilterd, straalM: input.straalM }, notities },
    all.length,
    (yield* fetchRows([...shown.keys()])).map((r) => ({ afstandM: shown.get(r.nummer) as number, ...r })),
    { bij: { naam: at.naam, lat: at.lat, lon: at.lon, ...(at.benadering ? { benadering: true } : {}) } },
  );
});

export const search = Effect.fn("rce.search")(function* (input: SearchInput): Effect.fn.Return<unknown, RceError, RceServices> {
  const applied = yield* resolveFilters(input);
  return input.bij === undefined ? yield* listed(applied, input.limit) : yield* near(applied, input.bij, input);
});
