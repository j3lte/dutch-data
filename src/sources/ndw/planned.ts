/**
 * `dutch-data ndw roadworks-planned`: planned roadworks and events from NDW's planning feed (12 MB gzip, 157 MB of
 * XML, ~10 000 situations, refreshed hourly). CLI only (AGENTS.md data etiquette): the feed is streamed situation by
 * situation, reduced to rows with VILD names, and cached for an hour; the filters run on the cached rows.
 * Most situations are municipal (no AlertC code, so no road number): `--bij`, `--zoek` and the beheerder find those.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { ToolServices } from "../../core/tool.ts";
import { formatResult, type Format } from "../../format.ts";
import { addDays, isDay, nlDate } from "../../lib/dates.ts";
import { nearest } from "../../lib/geo.ts";
import { roadKey } from "../../lib/roads.ts";
import { norm } from "../../lib/text.ts";
import { locate, placeUsed } from "../shared/pdok.ts";
import { type VildPoint, vildPoints } from "../shared/vild.ts";
import { isoMs, type Situation, type Soort, situations } from "./datex.ts";
import { NDW, SOURCE } from "./feed.ts";
import { kmFlag, limitFlag, parseFlags } from "./flags.ts";
import { streamItems } from "./stream.ts";
import { codesOf, localIso, place } from "./traffic.ts";

const URL_ = `${NDW}/planningsfeed_wegwerkzaamheden_en_evenementen.xml.gz`;
const VILD = { source: SOURCE, breakerKey: "ndw-gdr" };
const PDOK = { source: SOURCE, breakerKey: "ndw-pdok" };
const DAY_MS = 86_400_000;
const MAX_OUT = 512 * 1024 * 1024;
const SOORTEN = ["werk", "evenement", "alles"] as const;

export const PLANNED_USAGE = `dutch-data ndw roadworks-planned [options]

Planned roadworks and events on Dutch roads (NDW planning feed, all road managers, refreshed hourly). CLI only: the
feed is 157 MB of XML, read as a stream; rows are cached for an hour. Write the output to a file and read what you need.
Run it again with other flags instead of clearing the cache: opendata.ndw.nu answers 429 Too Many Requests to a few
big downloads within minutes.

  --van YYYY-MM-DD   from (default: now)
  --tot YYYY-MM-DD   until, inclusive (default: 14 days after --van)
  --weg A2           road (only situations with an AlertC location, mostly national and provincial roads)
  --bij <place>      within --km of a place or address, nearest first
  --km 10            radius for --bij
  --soort werk|evenement|alles   (default alles)
  --zoek <text>      words in the description, comment or beheerder ("Gemeente Breda")
  --limit 100        rows (max 10 000)

Output: pretty JSON (default); --json one row per line (NDJSON); --toon TOON.`;

interface PlannedRow {
  id: string;
  soort: Soort;
  wat: string[];
  weg: string | null;
  van: string | null;
  tot: string | null;
  start: string | null;
  eind: string | null;
  zeker: boolean;
  oorzaak: string | null;
  opmerking: string | null;
  beheerder: string | null;
  lat: number | null;
  lon: number | null;
  afstandKm?: number;
  _start: number;
  _eind: number;
  _tekst: string;
}

function toRow(s: Situation, vild: Map<number, VildPoint>): PlannedRow {
  const p = s.alertc.primair === null ? undefined : vild.get(s.alertc.primair);
  const q = s.alertc.secundair === null ? undefined : vild.get(s.alertc.secundair);
  const start = isoMs(s.start);
  const eind = isoMs(s.eind);
  return {
    id: s.id,
    soort: s.soort,
    wat: s.details.length > 0 ? s.details : [...new Set(s.types)],
    weg: p?.weg ?? null,
    van: place(p),
    tot: place(q),
    start: localIso(s.start),
    eind: localIso(s.eind),
    zeker: s.zeker,
    oorzaak: s.oorzaakTekst ?? s.oorzaak,
    opmerking: s.opmerking,
    beheerder: s.beheerder,
    lat: s.lat,
    lon: s.lon,
    _start: start ?? 0,
    _eind: eind ?? Number.MAX_SAFE_INTEGER,
    _tekst: norm([s.oorzaakTekst, s.opmerking, s.beheerder].filter(Boolean).join(" ")),
  };
}

const loadRows = Effect.fn("ndw.plannedRows")(function* () {
  const list: Situation[] = [];
  yield* streamItems({ url: URL_, closeTag: "</sit:situation>", endTag: "</mc:messageContainer>", maxOut: MAX_OUT }, (xml) => {
    for (const s of situations(xml)) list.push(s);
  });
  const vild = yield* vildPoints(VILD, codesOf(list));
  return list.map((s) => toRow(s, vild)).sort((a, b) => a._start - b._start);
});

const rows = Effect.fn("ndw.planned")(function* () {
  return yield* (yield* Cache).cached({ source: SOURCE, key: "planned:v1", ttlSeconds: 3600, staleSeconds: 6 * 3600 }, loadRows());
});

interface Opts {
  van: number;
  tot: number;
  weg?: string;
  bij?: string;
  km: number;
  soort: (typeof SOORTEN)[number];
  zoek?: string;
  limit: number;
}

function isDate(v: unknown): v is string {
  return typeof v === "string" && isDay(v);
}

function noDate(v: unknown, name: string): ToolInputError {
  return inputError(`--${name} '${String(v)}' is no date: use YYYY-MM-DD\n\n${PLANNED_USAGE}`);
}

/** Local midnight after day `d`: the inclusive end of `--tot` (23 or 25 hours on DST days, not always 24). */
export function dayEnd(d: string): number {
  return Date.parse(nlDate(addDays(d, 1)));
}

function period(f: Record<string, string | number | true>, now: number): [number, number] | ToolInputError {
  if (f.van !== undefined && !isDate(f.van)) return noDate(f.van, "van");
  if (f.tot !== undefined && !isDate(f.tot)) return noDate(f.tot, "tot");
  const van = isDate(f.van) ? Date.parse(nlDate(f.van)) : now;
  const tot = isDate(f.tot) ? dayEnd(f.tot) : van + 14 * DAY_MS;
  return tot > van ? [van, tot] : inputError(`--tot ${String(f.tot)} is before --van\n\n${PLANNED_USAGE}`);
}

function options(f: Record<string, string | number | true>, now: number): Opts | ToolInputError {
  const p = period(f, now);
  if (p instanceof ToolInputError) return p;
  const soort = (f.soort ?? "alles") as Opts["soort"];
  if (!SOORTEN.includes(soort)) return inputError(`--soort is werk, evenement or alles\n\n${PLANNED_USAGE}`);
  const limit = limitFlag(f, PLANNED_USAGE);
  if (limit instanceof ToolInputError) return limit;
  const km = kmFlag(f, PLANNED_USAGE);
  if (km instanceof ToolInputError) return km;
  const base = { van: p[0], tot: p[1], km, soort, limit };
  return { ...base, ...texts(f, ["weg", "bij", "zoek"]) };
}

function texts(f: Record<string, string | number | true>, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = f[n];
    if (typeof v === "string") out[n] = v;
  }
  return out;
}

function matches(o: Opts): (r: PlannedRow) => boolean {
  const key = o.weg === undefined ? undefined : roadKey(o.weg);
  const words = o.zoek === undefined ? [] : norm(o.zoek).split(" ").filter(Boolean);
  return (r) =>
    r._start < o.tot &&
    r._eind >= o.van &&
    (o.soort === "alles" || r.soort === o.soort) &&
    (key === undefined || (r.weg !== null && roadKey(r.weg) === key)) &&
    words.every((w) => r._tekst.includes(w));
}

const near = Effect.fn("ndw.plannedNear")(function* (list: PlannedRow[], o: Opts) {
  if (o.bij === undefined) return { hits: list };
  const at = yield* locate(PDOK, o.bij);
  return { hits: nearest(list, at, o.km, (r) => r, (r, afstandKm): PlannedRow => ({ ...r, afstandKm })), bij: placeUsed(at) };
});

function shown(r: PlannedRow): Omit<PlannedRow, "_start" | "_eind" | "_tekst"> {
  const { _start, _eind, _tekst, ...rest } = r;
  return rest;
}

/** The NDW docs page of the feed (checked 2026-12-20). */
export const PLANNED_URL = "https://docs.ndw.nu/producten/situatieberichten-v3/werkzaamheden-evenementen/";

export const plannedCommand = Effect.fn("ndw.plannedCommand")(function* (
  args: readonly string[],
  format: Format,
): Effect.fn.Return<string, ToolInputError | UpstreamError | SourceUnavailable, ToolServices> {
  const f = parseFlags(args, { van: "string", tot: "string", weg: "string", bij: "string", km: "number", soort: "string", zoek: "string", limit: "number" }, PLANNED_USAGE);
  if (f instanceof ToolInputError) return yield* f;
  if (f.help) return PLANNED_USAGE;
  const o = options(f, yield* Clock.currentTimeMillis);
  if (o instanceof ToolInputError) return yield* o;
  const { hits, bij } = yield* near((yield* rows()).filter(matches(o)), o);
  const rijen = hits.slice(0, o.limit).map(shown);
  if (format === "ndjson") return formatResult(rijen, format);
  return formatResult({ ...(bij ? { bij } : {}), aantal: hits.length, getoond: rijen.length, van: localIso(new Date(o.van).toISOString()), tot: localIso(new Date(o.tot).toISOString()), rijen, bron: "NDW planningsfeed wegwerkzaamheden en evenementen (opendata.ndw.nu)", url: PLANNED_URL }, format);
});
