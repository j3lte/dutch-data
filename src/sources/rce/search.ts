/**
 * rce_search: monuments that pass the filters, by register number; near a point by distance. The radius search asks
 * the endpoint for one point per monument in the bounding box, measures the distance here, then fetches the nearest.
 */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { km } from "../../lib/geo.ts";
import { locate, type Loc } from "../shared/pdok.ts";
import { ATTRIBUTION, PDOK_CALLER, select, totalOf, type RceError, type RceServices, type Row } from "./client.ts";
import { hasFilter, resolveFilters, type Applied, type FilterInput } from "./filters.ts";
import { boxQuery, searchQuery, shortQuery } from "./queries.ts";
import { byMonument, listRow, pointOf, type ListRow } from "./shape.ts";
import { monumentNumber } from "./sparql.ts";

export interface SearchInput extends FilterInput {
  bij?: string;
  straalM: number;
  limit: number;
}

const METRES_PER_DEGREE = 111_320;
const AREA_TYPES: ReadonlySet<string> = new Set(["gemeente", "woonplaats", "provincie", "wijk", "buurt"]);
const FILTER_HINT = "Give at least one of gemeente, woonplaats, provincie, bij, functie, tekst, architect, bouwjaarVan/bouwjaarTot or aard.";

export function architects(rows: readonly Row[], count: "b" | "n"): { architecten?: { naam: string; aantal: number }[] } {
  const found = rows.filter((r) => r.k === "architect" && r.a).map((r) => ({ naam: r.a as string, aantal: Number(r[count]) }));
  return found.length ? { architecten: found.sort((a, b) => b.aantal - a.aantal) } : {};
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

function answer(applied: Applied, totaal: number, rows: unknown[], extra: Record<string, unknown> = {}) {
  return {
    gefilterd: applied.gefilterd,
    ...extra,
    totaal,
    ...(totaal > rows.length ? { getoond: rows.length } : {}),
    ...(totaal === 0 ? { melding: "No rijksmonument matches these filters." } : {}),
    rows,
    ...(applied.notities.length ? { notities: applied.notities } : {}),
    bron: ATTRIBUTION,
  };
}

const listed = Effect.fn("rce.listed")(function* (applied: Applied, limit: number): Effect.fn.Return<unknown, RceError, RceServices> {
  if (!hasFilter(applied.filters)) return yield* inputError("no filter given", FILTER_HINT);
  const rows = yield* select(searchQuery(applied.filters, limit));
  const totaal = yield* totalOf(rows, "a");
  const numbers = rows.flatMap((r) => (r.k === "nr" && r.a && monumentNumber(r.a) ? [r.a] : [])).sort((a, b) => Number(a) - Number(b));
  return answer(applied, totaal, yield* fetchRows(numbers), architects(rows, "b"));
});

const centre = Effect.fn("rce.centre")(function* (bij: string): Effect.fn.Return<Loc, RceError, RceServices> {
  const at = yield* locate(PDOK_CALLER, bij);
  if (AREA_TYPES.has(at.type)) return yield* inputError(`"${bij}" is a ${at.type} (${at.naam}), not a point`, "For bij give an address, postcode + number or a coordinate; for a whole place use gemeente or woonplaats.");
  return at;
});

function box(at: Loc, metres: number): [number, number, number, number] {
  const dLat = metres / METRES_PER_DEGREE;
  const dLon = dLat / Math.cos((at.lat * Math.PI) / 180);
  return [at.lon - dLon, at.lat - dLat, at.lon + dLon, at.lat + dLat];
}

/** [number, metres] of the monuments within the radius, nearest first. */
function within(rows: readonly Row[], at: Loc, metres: number): [string, number][] {
  const out: [string, number][] = [];
  for (const r of rows) {
    const p = pointOf(r.a);
    if (!r.nr || !p) continue;
    const d = Math.round(km(at, p) * 1000);
    if (d <= metres) out.push([r.nr, d]);
  }
  return out.sort((a, b) => a[1] - b[1] || Number(a[0]) - Number(b[0]));
}

const near = Effect.fn("rce.near")(function* (applied: Applied, bij: string, input: SearchInput): Effect.fn.Return<unknown, RceError, RceServices> {
  const at = yield* centre(bij);
  const inBox = yield* select(boxQuery(applied.filters, box(at, input.straalM)));
  const all = within(inBox, at, input.straalM);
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
