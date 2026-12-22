/**
 * `dutch-data ndw travel-times`: travel times per road segment now, from NDW's v3 reistijden. CLI only (AGENTS.md data
 * etiquette): the measurements (56 MB of XML, each minute) are joined with the site index, built from the site
 * configuration (144 MB of XML, 67 500 segments) and kept 7 days. Both are streamed.
 *
 * The sites carry no road numbers: names do, in several styles ("0021hrl0319ra0" = RWS MONIBAS road 002 hectometre
 * 31.9; "N3 9,6 li naar 8,3"; "Muiden - Abcoude via A9"), so `--weg` is a reading of the names. MONIBAS segments have
 * no normal travel time: they show a speed, not a delay. A travel time of -1 means no data.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { type SourceUnavailable, ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { ToolServices } from "../../core/tool.ts";
import { formatResult, type Format } from "../../format.ts";
import { nearest } from "../../lib/geo.ts";
import { roadKey } from "../../lib/roads.ts";
import { norm } from "../../lib/text.ts";
import { elements, firstElement, firstText } from "../../lib/xml-scan.ts";
import { locate, placeUsed } from "../shared/pdok.ts";
import { NDW, SOURCE } from "./feed.ts";
import { kmFlag, limitFlag, parseFlags } from "./flags.ts";
import { streamItems } from "./stream.ts";
import { localIso } from "./traffic.ts";

const SITES_URL = `${NDW}/reistijden_configuratie_meetlocaties.xml.gz`;
const DATA_URL = `${NDW}/reistijden_meetgegevens.xml.gz`;
const PDOK = { source: SOURCE, breakerKey: "ndw-pdok" };
const MAX_OUT = 512 * 1024 * 1024;
const WEEK_S = 7 * 86_400;

export const TRAVEL_USAGE = `dutch-data ndw travel-times [options]

Travel times per road segment now (NDW reistijden, all road managers, each minute). CLI only: the measurements are
56 MB of XML and the segment list 144 MB (kept 7 days), both read as a stream. Write the output to a file.
Don't clear the cache or run it in a loop: opendata.ndw.nu answers 429 Too Many Requests to a few big downloads
within minutes.

  --min-delay 60   seconds slower than the normal travel time (default 60; 0 = every segment with data)
  --traag 30       instead: segments slower than this many km/h (also those without a normal time)
  --weg A2         road number as segment names spell it (a reading of the names: not every segment has one)
  --bij <place>    within --km of a place or address, nearest first
  --km 10          radius for --bij
  --naam <text>    words in the segment name
  --limit 100      rows (max 10 000)

Output: pretty JSON (default); --json one row per line (NDJSON); --toon TOON.`;

/** A site in the index: id, name, length in m, start lat, lon, roads read from the name. */
type Site = [string, string, number | null, number | null, number | null, string[]];

const MONIBAS = /^(\d{3})1(?:hr|vw)/;
const ROAD_IN_NAME = /(?:^|[^A-Za-z0-9])([ANS])\s?0*(\d{1,3})(?![0-9])/g;

/** Roads a segment name mentions: "A9", "N3"; a MONIBAS code by number only ("#2"), its letter is not in the code. */
export function siteRoads(name: string): string[] {
  const m = MONIBAS.exec(name);
  if (m) return [`#${Number(m[1])}`];
  const out: string[] = [];
  for (const r of name.matchAll(ROAD_IN_NAME)) {
    const key = `${r[1]}${r[2]}`;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

// Not lib/numbers `num`: that takes numbers only; this parses XML text, and "" is 0 here (Number("")) — kept as is.
function num(s: string | undefined): number | null {
  const n = Number(s);
  return s === undefined || !Number.isFinite(n) ? null : n;
}

function toSite(inner: string, id: string): Site {
  const name = firstElement(inner, "roa:measurementSiteName");
  const naam = (name && firstText(name.inner, "com:value")) ?? id;
  const [lat, lon] = (firstText(inner, "loc:posList") ?? "").trim().split(/\s+/);
  return [id, naam, num(firstText(inner, "loc:lengthAffected")), num(lat), num(lon), siteRoads(naam)];
}

const loadSites = Effect.fn("ndw.travelSites")(function* () {
  const out: Site[] = [];
  yield* streamItems({ url: SITES_URL, closeTag: "</roa:measurementSite>", endTag: "</mc:messageContainer>", maxOut: MAX_OUT }, (xml) => {
    for (const s of elements(xml, "roa:measurementSite")) {
      const id = /\bid="([^"]+)"/.exec(s.open)?.[1];
      if (id) out.push(toSite(s.inner, id));
    }
  });
  return out;
});

/** Measurements: id → [travel time s, normal s or null]; -1 or missing = no data, left out. */
interface Measured {
  tijd: string | null;
  m: Record<string, [number, number | null]>;
}

function measurement(inner: string): [string, number, number | null] | null {
  const id = /\bid="([^"]+)"/.exec(firstElement(inner, "roa:measurementSiteReference")?.open ?? "")?.[1];
  const tt = firstElement(inner, "roa:travelTime");
  const t = num(tt ? firstText(tt.inner, "roa:duration") : undefined);
  if (!id || t === null || t <= 0) return null;
  const nt = firstElement(inner, "roa:normallyExpectedTravelTime");
  const n = num(nt ? firstText(nt.inner, "roa:duration") : undefined);
  return [id, t, n !== null && n > 0 ? n : null];
}

const loadMeasured = Effect.fn("ndw.travelMeasured")(function* () {
  const out: Measured = { tijd: null, m: {} };
  yield* streamItems({ url: DATA_URL, closeTag: "</roa:siteMeasurements>", endTag: "</mc:messageContainer>", maxOut: MAX_OUT }, (xml) => {
    out.tijd ??= firstText(xml, "com:publicationTime") ?? null;
    for (const s of elements(xml, "roa:siteMeasurements")) {
      const r = measurement(s.inner);
      if (r) out.m[r[0]] = [r[1], r[2]];
    }
  });
  return out;
});

const cached = Effect.fn("ndw.travelCached")(function* () {
  const cache = yield* Cache;
  // sequential on purpose: opendata.ndw.nu answers 429 after a few big downloads within minutes (AGENTS.md); the two
  // feeds are never fetched in parallel
  const sites = yield* cache.cached({ source: SOURCE, key: "travel-sites:v1", ttlSeconds: WEEK_S, staleSeconds: 4 * WEEK_S }, loadSites());
  const measured = yield* cache.cached({ source: SOURCE, key: "travel-data:v1", ttlSeconds: 60, staleSeconds: 600 }, loadMeasured());
  return { sites, measured };
});

interface Row {
  id: string;
  naam: string;
  lengteM: number | null;
  reistijdS: number;
  normaalS: number | null;
  vertragingS: number | null;
  snelheidKmu: number | null;
  lat: number | null;
  lon: number | null;
  afstandKm?: number;
}

function toRow(s: Site, t: number, n: number | null): Row {
  const [id, naam, len, lat, lon] = s;
  return {
    id,
    naam,
    lengteM: len === null ? null : Math.round(len),
    reistijdS: Math.round(t),
    normaalS: n === null ? null : Math.round(n),
    vertragingS: n === null ? null : Math.round(t - n),
    snelheidKmu: len === null ? null : Math.round((len / t) * 36) / 10,
    lat,
    lon,
  };
}

interface Opts {
  minDelay: number;
  traag?: number;
  weg?: string;
  bij?: string;
  km: number;
  naam?: string;
  limit: number;
}

function options(f: Record<string, string | number | true>): Opts | ToolInputError {
  const limit = limitFlag(f, TRAVEL_USAGE);
  if (limit instanceof ToolInputError) return limit;
  const km = kmFlag(f, TRAVEL_USAGE);
  if (km instanceof ToolInputError) return km;
  const o: Opts = { minDelay: Number(f["min-delay"] ?? 60), km, limit };
  if (typeof f.traag === "number") o.traag = f.traag;
  for (const k of ["weg", "bij", "naam"] as const) if (typeof f[k] === "string") o[k] = f[k];
  return o;
}

function slowEnough(o: Opts): (r: Row) => boolean {
  if (o.traag !== undefined) {
    const max = o.traag;
    return (r) => r.snelheidKmu !== null && r.snelheidKmu < max;
  }
  return (r) => o.minDelay <= 0 || (r.vertragingS !== null && r.vertragingS >= o.minDelay);
}

function siteFilter(o: Opts): (s: Site) => boolean {
  const key = o.weg === undefined ? undefined : roadKey(o.weg);
  const number = key === undefined ? undefined : `#${key.replace(/^[A-Z]+/, "")}`;
  const words = o.naam === undefined ? [] : norm(o.naam).split(" ").filter(Boolean);
  return (s) => {
    if (key !== undefined && !s[5].includes(key) && !s[5].includes(number ?? "")) return false;
    if (words.length === 0) return true;
    const name = norm(s[1]);
    return words.every((w) => name.includes(w));
  };
}

function bySpeed(a: Row, b: Row): number {
  return (a.snelheidKmu ?? Infinity) - (b.snelheidKmu ?? Infinity);
}

function byWorst(a: Row, b: Row): number {
  return (b.vertragingS ?? -Infinity) - (a.vertragingS ?? -Infinity) || (a.snelheidKmu ?? Infinity) - (b.snelheidKmu ?? Infinity);
}

const near = Effect.fn("ndw.travelNear")(function* (list: Row[], o: Opts) {
  if (o.bij === undefined) return { hits: list.sort(o.traag === undefined ? byWorst : bySpeed) };
  const at = yield* locate(PDOK, o.bij);
  return { hits: nearest(list, at, o.km, (r) => r, (r, afstandKm): Row => ({ ...r, afstandKm })), bij: placeUsed(at) };
});

/** The NDW docs page of the feed (checked 2026-12-20). */
export const TRAVEL_URL = "https://docs.ndw.nu/producten/reistijden/";

export const travelCommand = Effect.fn("ndw.travelCommand")(function* (
  args: readonly string[],
  format: Format,
): Effect.fn.Return<string, ToolInputError | UpstreamError | SourceUnavailable, ToolServices> {
  const f = parseFlags(args, { "min-delay": "number", traag: "number", weg: "string", bij: "string", km: "number", naam: "string", limit: "number" }, TRAVEL_USAGE);
  if (f instanceof ToolInputError) return yield* f;
  if (f.help) return TRAVEL_USAGE;
  const o = options(f);
  if (o instanceof ToolInputError) return yield* o;
  const { sites, measured } = yield* cached();
  const keep = siteFilter(o);
  const slow = slowEnough(o);
  const rows: Row[] = [];
  for (const s of sites) {
    const m = measured.m[s[0]];
    if (!m || !keep(s)) continue;
    const r = toRow(s, m[0], m[1]);
    if (slow(r)) rows.push(r);
  }
  // --traag asks for the slowest; the default for the most delayed (MONIBAS segments have no delay)
  const { hits, bij } = yield* near(rows, o);
  const rijen = hits.slice(0, o.limit);
  if (format === "ndjson") return formatResult(rijen, format);
  return formatResult({ ...(bij ? { bij } : {}), aantal: hits.length, getoond: rijen.length, rijen, bron: `NDW reistijden, ${localIso(measured.tijd) ?? "unknown time"}`, url: TRAVEL_URL }, format);
});
