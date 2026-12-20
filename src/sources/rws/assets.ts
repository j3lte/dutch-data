/**
 * rws_assets: Rijkswaterstaat's managed objects (DISK beheerobjecten on GDR): bridges, tunnels, viaducts, locks,
 * pumping stations. One layer per kind. `route` is "A2" (no padding); text fields are space-padded; there is no
 * gemeente field, so a gemeente is an envelope query on the server plus the exact boundary here.
 */
import { Effect } from "effect";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Cache } from "../../core/cache/cache.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { inPoly, nearest } from "../../lib/geo.ts";
import { sqlString } from "../../lib/sql.ts";
import { type GdrFeature, type GdrQuery, gdrQuery, trimmed } from "../shared/gdr.ts";
import { locate, locateArea } from "../shared/pdok.ts";
import { coord, GEO, parseRoad } from "./roads.ts";

/** Layer ids of `disk_beheerobjecten` (probe 2026-12-18). */
export const ASSET_LAYERS = {
  brug_beweegbaar: 4,
  brug_vast: 5,
  tunnel: 29,
  viaduct: 30,
  aquaduct: 1,
  ecoduct: 9,
  schutsluis: 23,
  spuisluis: 25,
  keersluis: 17,
  gemaal: 11,
  stormvloedkering: 26,
  stuw: 27,
} as const;
export type AssetSoort = keyof typeof ASSET_LAYERS;

const PDOK = { source: "rws", breakerKey: "rws-pdok" };
const SERVICE = "disk_beheerobjecten";
const FIELDS = ["naam", "complex_naam", "route", "beheerder", "relatie_tot_weg", "stichtingsjaar"];
const PAGE = 2000;
const MAX_PAGES = 5;
const NEAR_KM = 10;
const DAY_S = 86_400;
/** The data.overheid.nl record of DISK beheerobjecten (checked 2026-12-20). */
export const ASSETS_URL = "https://data.overheid.nl/dataset/53851-disk-beheerobjecten";
const BRON = "DISK beheerobjecten (Rijkswaterstaat GDR)";

export interface AssetInput {
  soort: AssetSoort;
  wegnummer?: string;
  gemeente?: string;
  bij?: string;
  alleenAantal: boolean;
  limit: number;
}

export interface Asset {
  naam: string | null;
  complex: string | null;
  route: string | null;
  beheerder: string | null;
  relatieTotWeg: string | null;
  bouwjaar: number | null;
  lat: number | null;
  lon: number | null;
  afstandKm?: number;
}

function asset(f: GdrFeature): Asset {
  const a = f.attributes;
  const naam = trimmed(a.naam);
  return {
    naam: naam && naam.toLowerCase() !== "naam onbekend" ? naam : null,
    complex: trimmed(a.complex_naam),
    route: trimmed(a.route),
    beheerder: trimmed(a.beheerder),
    relatieTotWeg: trimmed(a.relatie_tot_weg),
    bouwjaar: typeof a.stichtingsjaar === "number" ? a.stichtingsjaar : null,
    lat: coord(f.lat),
    lon: coord(f.lon),
  };
}

type Err = ToolInputError | UpstreamError | SourceUnavailable;
type Out = { soort: AssetSoort; aantal: number; objecten: Asset[]; gebied?: string; let?: string[]; bron: string; url: string };

const whereOf = Effect.fn("rws.assetWhere")(function* (wegnummer: string | undefined) {
  if (wegnummer === undefined) return "1=1";
  const r = parseRoad(wegnummer);
  if (!r) return yield* inputError(`'${wegnummer}' is no road number: use one like A2 or N201.`);
  return `route=${sqlString(r.hmp)}`;
});

/** Every object in the envelope (pages of 2 000, bounded); `capped` when the bound cut it off. */
const inEnvelope = Effect.fn("rws.assetsInEnvelope")(function* (base: Omit<GdrQuery, "limit" | "offset">) {
  const out: GdrFeature[] = [];
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = yield* gdrQuery(GEO, { ...base, limit: PAGE, offset: i * PAGE }, { ttlSeconds: DAY_S });
    out.push(...r.features);
    if (!r.more) return { features: out, capped: false };
  }
  return { features: out, capped: true };
});

function capNote(capped: boolean): { let?: string[] } {
  return capped ? { let: [`Stopped after ${MAX_PAGES * PAGE} objects in the area: aantal is at least this many. Narrow with wegnummer.`] } : {};
}

function baseQuery(soort: AssetSoort, where: string): Omit<GdrQuery, "limit" | "offset"> {
  return { service: SERVICE, layer: ASSET_LAYERS[soort], where, outFields: FIELDS, geometry: true, orderBy: "objectid" };
}

const inGemeente = Effect.fn("rws.assetsInGemeente")(function* (i: AssetInput, where: string): Effect.fn.Return<Out, Err, Upstream | Cache> {
  const area = yield* locateArea(PDOK, i.gemeente ?? "");
  const { features, capped } = yield* inEnvelope({ ...baseQuery(i.soort, where), envelope: area.bbox });
  const hits = features.filter((f) => f.lat !== null && f.lon !== null && inPoly(f.lon, f.lat, area.geometry)).map(asset);
  return { soort: i.soort, aantal: hits.length, objecten: i.alleenAantal ? [] : hits.slice(0, i.limit), gebied: area.naam, ...capNote(capped), bron: BRON, url: ASSETS_URL };
});

/** Degrees around a point that hold a NEAR_KM circle (a degree of longitude is ~68 km at 52°N). */
function around(lat: number, lon: number): [number, number, number, number] {
  const dLat = NEAR_KM / 111;
  const dLon = NEAR_KM / (111 * Math.cos((lat * Math.PI) / 180));
  return [lon - dLon, lat - dLat, lon + dLon, lat + dLat];
}

const nearPlace = Effect.fn("rws.assetsNear")(function* (i: AssetInput, where: string): Effect.fn.Return<Out, Err, Upstream | Cache> {
  const p = yield* locate(PDOK, i.bij ?? "");
  const { features, capped } = yield* inEnvelope({ ...baseQuery(i.soort, where), envelope: around(p.lat, p.lon) });
  // The radius gets the 0.04 km that testing the 0.1 km rounded distance used to allow (see rws/waterways.ts).
  const hits = nearest(features.map(asset), p, NEAR_KM + 0.04, (a) => a, (a, afstandKm) => ({ ...a, afstandKm }));
  return { soort: i.soort, aantal: hits.length, objecten: i.alleenAantal ? [] : hits.slice(0, i.limit), gebied: p.naam, ...capNote(capped), bron: BRON, url: ASSETS_URL };
});

const listed = Effect.fn("rws.assetsListed")(function* (i: AssetInput, where: string): Effect.fn.Return<Out, Err, Upstream | Cache> {
  const base = baseQuery(i.soort, where);
  const count = gdrQuery(GEO, { ...base, countOnly: true }, { ttlSeconds: DAY_S });
  if (i.alleenAantal) return { soort: i.soort, aantal: (yield* count).count ?? 0, objecten: [], bron: BRON, url: ASSETS_URL };
  const [c, page] = yield* Effect.all([count, gdrQuery(GEO, { ...base, limit: i.limit }, { ttlSeconds: DAY_S })], { concurrency: 2 });
  return { soort: i.soort, aantal: c.count ?? page.features.length, objecten: page.features.map(asset), bron: BRON, url: ASSETS_URL };
});

export const findAssets = Effect.fn("rws.findAssets")(function* (i: AssetInput): Effect.fn.Return<Out, Err, Upstream | Cache> {
  if (i.gemeente !== undefined && i.bij !== undefined) return yield* inputError("Give gemeente or bij, not both.");
  const where = yield* whereOf(i.wegnummer);
  if (i.gemeente !== undefined) return yield* inGemeente(i, where);
  if (i.bij !== undefined) return yield* nearPlace(i, where);
  return yield* listed(i, where);
});
