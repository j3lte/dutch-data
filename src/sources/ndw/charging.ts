/**
 * ndw_charging: EV charging points now (NDW DOT-NL, `charging-api.ts`) in a gemeente/wijk/buurt outline, around a
 * place or in a bbox: filters on the connectors, the likely doubles, totals.
 */
import { Clock, Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { amsterdamIso } from "../../lib/dates.ts";
import { boxAround, inPoly, metres } from "../../lib/geo.ts";
import { PROVINCIES } from "../../lib/provinces.ts";
import { inNetherlands, NL_WGS84 } from "../../lib/rd.ts";
import { locate, locateArea, placeUsed } from "../shared/pdok.ts";
import { type Bbox, type ChargeRow, type ChargeSet, chargingIn, type Connector } from "./charging-api.ts";
import { SOURCE } from "./feed.ts";

const PDOK = { source: SOURCE, breakerKey: "ndw-pdok" };
/** NDW refuses a larger box (400). */
const MAX_DEG2 = 1;
const DEFAULT_KM = 1;
const DOUBLE_M = 25;
const OLD_MS = 3 * 86_400_000;
const WORD_SPLIT = /[^\p{L}\p{N}]+/u;
/** As a gebied these resolve to a village called Nederland. */
const COUNTRY = /^(heel\s+)?(nederland|(the\s+)?netherlands)$/i;
const NATIONAL_FILE = "https://opendata.ndw.nu/charging_point_locations.geojson.gz";
/** "Noord Holland" finds a village too: spaces and hyphens do not tell names apart. */
const NAME_GAPS = /[\s-]+/g;
const PROVINCE_BY_KEY = new Map<string, string>([...PROVINCIES, "Fryslân"].map((p) => [provinceKey(p), p]));
/** Area types smaller than a gemeente: a provincie's name that lands there is surprising. */
const SMALL_AREAS = new Set(["woonplaats", "wijk", "buurt"]);
const LIMITS = `lon ${NL_WGS84.minLon}-${NL_WGS84.maxLon}, lat ${NL_WGS84.minLat}-${NL_WGS84.maxLat}`;

/** The NDW docs page of the API (checked 2026-12-22). */
export const CHARGING_URL = "https://docs.ndw.nu/en/data-uitwisseling/interface-beschrijvingen/dafne-api/dafne_api_consumer_pull/";

export interface ChargingInput {
  gebied?: string;
  bij?: string;
  km?: number;
  bbox?: readonly number[];
  minKw?: number;
  alleenVrij: boolean;
  limit: number;
}

/** The asked area: what the answer says about it, the box to fetch, and which rows of the box belong to it. */
interface Scope {
  head: { gebied?: { naam: string; type: string }; bij?: { naam: string; benadering?: true; km: number } };
  box: Bbox;
  holds(r: ChargeRow): boolean;
  /** what the asker should know about the area found */
  note?: string;
  /** only with `bij` */
  metres?: (r: ChargeRow) => number;
}

/** Rounded outward to 4 decimals (~11 m), so near-equal questions share one cached box; 1e-6 absorbs float noise. */
function outward([x0, y0, x1, y1]: Bbox): Bbox {
  return [Math.floor(x0 * 1e4 + 1e-6) / 1e4, Math.floor(y0 * 1e4 + 1e-6) / 1e4, Math.ceil(x1 * 1e4 - 1e-6) / 1e4, Math.ceil(y1 * 1e4 - 1e-6) / 1e4];
}

/** With a margin for float noise: a box of exactly 1 square degree is allowed. */
function tooLarge([x0, y0, x1, y1]: Bbox): boolean {
  return (x1 - x0) * (y1 - y0) > MAX_DEG2 + 1e-9;
}

function within([x0, y0, x1, y1]: Bbox): (r: ChargeRow) => boolean {
  return (r) => r.lon >= x0 && r.lon <= x1 && r.lat >= y0 && r.lat <= y1;
}

function inputProblem(i: ChargingInput): ToolInputError | undefined {
  if ([i.gebied, i.bij, i.bbox].filter((x) => x !== undefined).length !== 1) {
    return inputError("give exactly one of gebied, bij or bbox", "gebied: 'Utrecht' or 'Lombok Utrecht'; bij: an address or place (with km); bbox: [minLon, minLat, maxLon, maxLat].");
  }
  if (i.km !== undefined && i.bij === undefined) return inputError("km only works with bij", "Drop km, or ask with bij: an address or place.");
  return undefined;
}

/** Lat first: latitudes of the country are 50-54, longitudes 3-8. */
function swapped([x0, y0]: Bbox): boolean {
  return x0 >= 50 && y0 <= 8;
}

function bboxProblem(box: Bbox): ToolInputError | undefined {
  const [x0, y0, x1, y1] = box;
  const hint = `Give [minLon, minLat, maxLon, maxLat] in WGS84 within ${LIMITS}, e.g. [5.10, 52.08, 5.13, 52.10].`;
  if (!(x0 < x1 && y0 < y1)) return inputError("bbox needs min < max for both lon and lat", hint);
  const inside = [[x0, y0], [x1, y1]].every(([lon = 0, lat = 0]) => inNetherlands({ kind: "wgs84", lon, lat, swapped: false }));
  if (!inside) return inputError(`bbox is outside the Netherlands (${LIMITS})`, swapped(box) ? `These look like lat, lon: swap them. ${hint}` : hint);
  // the box that is fetched: rounding outward can push a box just over the limit
  if (tooLarge(outward(box))) return inputError("bbox is larger than 1 square degree", "Ask a smaller bbox, or a gemeente, wijk or buurt as gebied.");
  return undefined;
}

const bboxScope = Effect.fn("ndw.chargingBbox")(function* (bbox: readonly number[]) {
  const asked = [...bbox] as Bbox;
  const problem = bboxProblem(asked);
  if (problem) return yield* problem;
  return { head: {}, box: outward(asked), holds: within(asked) } satisfies Scope;
});

const nearScope = Effect.fn("ndw.chargingNear")(function* (bij: string, km: number) {
  const at = yield* locate(PDOK, bij);
  function away(r: ChargeRow): number {
    return metres(at, r);
  }
  return { head: { bij: { ...placeUsed(at), km } }, box: outward(boxAround(at, km * 1000)), holds: (r) => away(r) <= km * 1000, metres: away } satisfies Scope;
});

function provinceKey(name: string): string {
  return name.toLowerCase().replace(NAME_GAPS, "");
}

function notProvince(gebied: string, area: { naam: string; type: string }): string | undefined {
  const province = PROVINCE_BY_KEY.get(provinceKey(gebied));
  if (province === undefined || !SMALL_AREAS.has(area.type)) return undefined;
  return `This is the ${area.type} ${area.naam}, not the provincie; ask 'provincie ${province}'.`;
}

const areaScope = Effect.fn("ndw.chargingArea")(function* (gebied: string) {
  if (COUNTRY.test(gebied.trim())) {
    return yield* inputError("gebied is the whole country, too large for one call", `National figures: download ${NATIONAL_FILE}. Or ask a gemeente, woonplaats, wijk or buurt.`);
  }
  const area = yield* locateArea(PDOK, gebied);
  const box = outward(area.bbox);
  if (tooLarge(box)) return yield* inputError(`${area.naam} spans more than 1 square degree, too large for one call`, "Ask a smaller area: a gemeente, woonplaats, wijk or buurt.");
  const note = notProvince(gebied.trim(), area);
  return { head: { gebied: { naam: area.naam, type: area.type } }, box, holds: (r) => inPoly(r.lon, r.lat, area.geometry), ...(note ? { note } : {}) } satisfies Scope;
});

const scopeOf = Effect.fn("ndw.chargingScope")(function* (i: ChargingInput) {
  const problem = inputProblem(i);
  if (problem) return yield* problem;
  if (i.bbox !== undefined) return yield* bboxScope(i.bbox);
  if (i.bij !== undefined) return yield* nearScope(i.bij, i.km ?? DEFAULT_KM);
  return yield* areaScope(i.gebied ?? "");
});

/** The same address whatever the word order: "14 Zoutmanstraat" = "Zoutmanstraat 14". */
function addressKey(adres: string | null): string {
  return (adres ?? "").toLowerCase().split(WORD_SPLIT).filter(Boolean).sort().join(" ");
}

function byNewest(a: ChargeRow, b: ChargeRow): number {
  return (b.bijgewerkt ?? 0) - (a.bijgewerkt ?? 0) || a.id.localeCompare(b.id);
}

/** Another operator's entry of the same pole: close, and a connector type with the same count. */
function samePole(older: ChargeRow, newer: ChargeRow): boolean {
  if (older.cpo === null || newer.cpo === null || older.cpo === newer.cpo || metres(older, newer) > DOUBLE_M) return false;
  // a location has a handful of connector rows: a small constant
  return older.aansluitingen.some((a) => newer.aansluitingen.some((b) => a.type === b.type && a.totaal === b.totaal));
}

/** A newer location stands for one pole per other operator. */
function claim(newer: ChargeRow, older: ChargeRow): string {
  return `${newer.id}\n${older.cpo}`;
}

/** The newest entry before `list[i]` that is the same pole, unflagged and still free for this operator. */
function twinOf(list: readonly ChargeRow[], i: number, older: ChargeRow, flagged: ReadonlyMap<string, string>, used: ReadonlySet<string>): ChargeRow | undefined {
  // at most ~50 locations share an address nationwide: the pairwise loop is bounded
  for (let j = 0; j < i; j++) {
    const newer = list[j];
    if (newer && !flagged.has(newer.id) && !used.has(claim(newer, older)) && samePole(older, newer)) return newer;
  }
  return undefined;
}

/**
 * The same pole listed by two or more operators (mostly TotalEnergies and Velian): older id → newer id. A flagged one
 * is no twin, so subtracting the flagged ones never counts a pole zero times.
 */
function doubles(rows: readonly ChargeRow[]): Map<string, string> {
  const groups = new Map<string, ChargeRow[]>();
  for (const r of rows) {
    const key = addressKey(r.adres);
    if (key === "") continue;
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const list of groups.values()) {
    list.sort(byNewest);
    for (const [i, older] of list.entries()) {
      const twin = twinOf(list, i, older, out, used);
      if (!twin) continue;
      out.set(older.id, twin.id);
      used.add(claim(twin, older));
    }
  }
  return out;
}

/** minKw and alleenVrij must hold on the same connector row; unknown power never reaches a minimum. */
function fits(i: ChargingInput): (c: Connector) => boolean {
  return (c) => (i.minKw === undefined || (c.kw !== null && c.kw >= i.minKw)) && (!i.alleenVrij || c.vrij > 0);
}

interface Match {
  row: ChargeRow;
  /** the connector rows that pass the filters */
  aansluitingen: Connector[];
  kw: number;
  vrij: number;
  totaal: number;
  afstand: number;
}

function matchOf(row: ChargeRow, ok: (c: Connector) => boolean, scope: Scope): Match | undefined {
  const aansluitingen = row.aansluitingen.filter(ok);
  if (aansluitingen.length === 0) return undefined;
  let [kw, vrij, totaal] = [-1, 0, 0];
  for (const c of aansluitingen) {
    kw = Math.max(kw, c.kw ?? -1);
    vrij += c.vrij;
    totaal += c.totaal;
  }
  return { row, aansluitingen, kw, vrij, totaal, afstand: scope.metres?.(row) ?? 0 };
}

/** Without `bij`. */
function order(a: Match, b: Match): number {
  return b.kw - a.kw || b.vrij - a.vrij || a.row.id.localeCompare(b.row.id);
}

function nearest(a: Match, b: Match): number {
  return a.afstand - b.afstand || a.row.id.localeCompare(b.row.id);
}

/** The matches that stand for a pole another match already stands for: in a group of twins all but the newest. */
function repeats(matches: readonly Match[], twins: ReadonlyMap<string, string>): Match[] {
  const newest = new Map<string, Match>();
  const out: Match[] = [];
  for (const m of matches) {
    // a flagged entry is no twin, so the twin id (or the row's own) names the group
    const pole = twins.get(m.row.id) ?? m.row.id;
    const kept = newest.get(pole);
    if (!kept) newest.set(pole, m);
    else if (byNewest(m.row, kept.row) < 0) {
      newest.set(pole, m);
      out.push(kept);
    } else out.push(m);
  }
  return out;
}

/**
 * `mogelijkDubbel` is what to subtract for a lower estimate. A repeated entry goes whole, also a connector type its
 * twin lacks (0 of 1 145 pairs nationwide, 2026-12-22).
 */
function totals(matches: readonly Match[], twins: ReadonlyMap<string, string>) {
  const all = { aansluitingen: 0, vrij: 0 };
  for (const m of matches) {
    all.aansluitingen += m.totaal;
    all.vrij += m.vrij;
  }
  const twice = { locaties: 0, aansluitingen: 0, vrij: 0 };
  for (const m of repeats(matches, twins)) {
    twice.locaties++;
    twice.aansluitingen += m.totaal;
    twice.vrij += m.vrij;
  }
  return { ...all, ...(twice.locaties > 0 ? { mogelijkDubbel: twice } : {}) };
}

interface Facts {
  input: ChargingInput;
  set: ChargeSet;
  area: readonly ChargeRow[];
  matches: readonly Match[];
  note: string | undefined;
  dubbel: boolean;
  now: number;
}

function doubleNote(f: Facts): string | undefined {
  return f.dubbel ? "Some poles are listed by two or more operators (mogelijkDubbelVan) and counted more than once: subtract totalen.mogelijkDubbel for a lower estimate." : undefined;
}

function oldNote(f: Facts): string | undefined {
  const n = f.matches.filter((m) => m.row.bijgewerkt === null || f.now - m.row.bijgewerkt > OLD_MS).length;
  return n === 0 ? undefined : `${n} location(s) have a status older than 3 days (bijgewerkt): vrij may be wrong there.`;
}

function unknownPowerNote(f: Facts): string | undefined {
  const left = f.input.minKw !== undefined && f.area.some((r) => r.aansluitingen.some((c) => c.kw === null));
  return left ? "Connectors of unknown power are left out with minKw." : undefined;
}

function incompleteNote(f: Facts): string | undefined {
  if (f.set.compleet) return undefined;
  const { totaal, gelezen } = f.set;
  // locations can have been added since the first total: only a lower number is worth naming
  const short = totaal !== null && gelezen < totaal;
  const of = totaal === null ? " (NDW gave no total)" : short ? ` of ${totaal}` : "";
  return `The list is incomplete: read ${gelezen}${of} locations in this box, so counts and totals are too low.`;
}

function areaNote(f: Facts): string | undefined {
  return f.note;
}

const NOTES = [areaNote, incompleteNote, doubleNote, oldNote, unknownPowerNote];

function notes(f: Facts): { let?: string[] } {
  const out = NOTES.flatMap((n) => n(f) ?? []);
  return out.length === 0 ? {} : { let: out };
}

function shown(m: Match, scope: Scope, twins: ReadonlyMap<string, string>) {
  const { row } = m;
  return {
    id: row.id,
    adres: row.adres,
    exploitant: row.exploitant,
    lat: row.lat,
    lon: row.lon,
    ...(scope.metres ? { afstandM: Math.round(m.afstand) } : {}),
    aansluitingen: m.aansluitingen,
    bijgewerkt: row.bijgewerkt === null ? null : amsterdamIso(row.bijgewerkt),
    mogelijkDubbelVan: twins.get(row.id) ?? null,
  };
}

export const chargingAt = Effect.fn("ndw.chargingAt")(function* (i: ChargingInput, now: number) {
  const scope: Scope = yield* scopeOf(i);
  const set = yield* chargingIn(scope.box);
  // over everything fetched: the twin of a row may lie just outside the area
  const twins = doubles(set.rijen);
  const area = set.rijen.filter(scope.holds);
  const ok = fits(i);
  const matches = area.flatMap((r) => matchOf(r, ok, scope) ?? []).sort(scope.metres ? nearest : order);
  const totalen = totals(matches, twins);
  return {
    ...scope.head,
    aantal: matches.length,
    totaalInGebied: area.length,
    totalen,
    locaties: matches.slice(0, i.limit).map((m) => shown(m, scope, twins)),
    ...notes({ input: i, set, area, matches, note: scope.note, dubbel: totalen.mogelijkDubbel !== undefined, now }),
    bron: `NDW DOT-NL, ${amsterdamIso(set.tijd)}`,
    url: CHARGING_URL,
  };
});

export const charging = Effect.fn("ndw.charging")(function* (i: ChargingInput) {
  return yield* chargingAt(i, yield* Clock.currentTimeMillis);
});
