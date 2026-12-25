/**
 * pdok_locate: which provincie, gemeente, woonplaats, wijk, buurt and waterschap contain a point or an address, and
 * which perceel. A point takes two parallel reverse requests (the areas that contain it; the nearest address); an
 * address one `free` request whose doc already carries every code and name.
 */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { inNetherlands, parsePoint, type ParsedPoint } from "../../lib/rd.ts";
import { findAddressDoc, reversePage, type AdresDoc, type DocsPage, type PdokDoc, type ReversePoint } from "../shared/pdok.ts";
import { AREA_FL, AREA_TYPES, areaOf, CRS_PUNT, LICENCE_BRK, LOC_CALLER, MAX_ITEMS, neitherPointNorAddress, puntOf, type AreaRef, type AreaType } from "./client.ts";
import { puntFromRd, puntFromWgs84, type Punt } from "../shared/point.ts";
import type { PdokFn } from "./types.ts";

/** An address within this many metres is named as the nearest one. */
const NEAREST_M = 250;
const AREA_ROWS = 20;
const POINT_FL = `type,afstand,identificatie,weergavenaam,${AREA_FL}`;
const ADDRESS_FL = `${AREA_FL},centroide_ll,centroide_rd,gekoppeld_perceel`;
const PLACE_HINT = "For a place, gemeente, wijk or buurt use cbs_region or politie_area (codes, names), or dutch_data_map for a boundary file.";
const OUTSIDE_HINT = "Give a point on Dutch land: lat,lon ('52.3731,4.8926'), RD x,y ('121000,487000') or an address.";

interface LocateAddress extends AdresDoc {
  gekoppeld_perceel?: string[];
  centroide_ll?: string;
  centroide_rd?: string;
}

type Gebied = Record<AreaType, AreaRef | null>;

export interface LocateResult {
  punt: Punt;
  gebied: Gebied;
  percelen: string[];
  meerPercelen?: number;
  dichtstbijzijndAdres?: { naam: string; afstandM: number } | null;
  adres?: string;
  benadering?: boolean;
  notities?: string[];
  licentie?: string;
  crs: string;
  bron: string[];
}

/** An address doc carries every area's code and name. */
function gebiedOfAddress(d: PdokDoc): Gebied {
  const out = {} as Gebied;
  for (const t of AREA_TYPES) out[t] = areaOf(d, t);
  return out;
}

/** A reverse answer has one doc per area type, each with its own type's code and name. */
function gebiedOfReverse(docs: readonly PdokDoc[]): Gebied {
  const byType = new Map<string, PdokDoc>();
  for (const d of docs) if (d.type && !byType.has(d.type)) byType.set(d.type, d);
  const out = {} as Gebied;
  for (const t of AREA_TYPES) {
    const d = byType.get(t);
    out[t] = d ? areaOf(d, t) : null;
  }
  return out;
}

/** The point as the reverse endpoint takes it, plus its Punt. */
function pointOf(p: ParsedPoint): { at: ReversePoint; punt: Punt } {
  return p.kind === "rd" ? { at: { x: p.x, y: p.y }, punt: puntFromRd(p.x, p.y) } : { at: { lat: p.lat, lon: p.lon }, punt: puntFromWgs84(p.lat, p.lon) };
}

function nearestOf(page: DocsPage<PdokDoc>): { naam: string; afstandM: number } | null {
  const d = page.docs[0];
  return d?.weergavenaam && typeof d.afstand === "number" && d.afstand <= NEAREST_M ? { naam: d.weergavenaam, afstandM: Math.round(d.afstand) } : null;
}

/** The perceel ids come from the BRK kadastrale kaart: its licence goes with them. */
function licenceOf(percelen: readonly string[]): { licentie?: string } {
  return percelen.length ? { licentie: LICENCE_BRK } : {};
}

const locatePoint = Effect.fn("pdok.locatePoint")(function* (p: ParsedPoint): PdokFn<LocateResult> {
  const { at, punt } = pointOf(p);
  const [areas, near] = yield* Effect.all(
    [
      reversePage(LOC_CALLER, at, [...AREA_TYPES, "perceel"], { distance: 0, rows: AREA_ROWS, fl: POINT_FL }),
      reversePage(LOC_CALLER, at, ["adres"], { distance: NEAREST_M, rows: 1, fl: "weergavenaam,afstand" }),
    ],
    { concurrency: 2 },
  );
  const gebied = gebiedOfReverse(areas.docs);
  if (!gebied.gemeente) return yield* inputError("that point lies outside Dutch land and municipal territory", OUTSIDE_HINT);
  const percelen = areas.docs.filter((d) => d.type === "perceel" && d.identificatie).map((d) => String(d.identificatie));
  return {
    punt,
    gebied,
    percelen: percelen.slice(0, MAX_ITEMS),
    ...(percelen.length > MAX_ITEMS ? { meerPercelen: percelen.length - MAX_ITEMS } : {}),
    dichtstbijzijndAdres: nearestOf(near),
    ...(p.kind === "wgs84" && p.swapped ? { notities: ["read as lon,lat and swapped to lat,lon"] } : {}),
    ...licenceOf(percelen),
    crs: CRS_PUNT,
    bron: [areas.url, near.url],
  };
});

const locateAddress = Effect.fn("pdok.locateAddress")(function* (input: string): PdokFn<LocateResult> {
  const { doc, url, approx } = yield* findAddressDoc<LocateAddress>(LOC_CALLER, input, ADDRESS_FL, PLACE_HINT);
  const punt = puntOf(doc);
  if (!punt) return yield* inputError(`PDOK returned no coordinate for ${doc.weergavenaam}`);
  const ids = (doc.gekoppeld_perceel ?? []).filter(Boolean);
  return {
    punt,
    gebied: gebiedOfAddress(doc),
    percelen: ids.slice(0, MAX_ITEMS),
    ...(ids.length > MAX_ITEMS ? { meerPercelen: ids.length - MAX_ITEMS } : {}),
    adres: doc.weergavenaam,
    ...(approx ? { benadering: true } : {}),
    ...licenceOf(ids),
    crs: CRS_PUNT,
    bron: [url],
  };
});

export const pdokLocate = Effect.fn("pdok.locate")(function* (input: { locatie: string }): PdokFn<LocateResult> {
  const s = input.locatie.trim();
  const p = parsePoint(s);
  if (p && inNetherlands(p)) return yield* locatePoint(p);
  // two numbers outside the country ("3511 99") may still be an address
  return yield* (p ? neitherPointNorAddress(locateAddress(s), s, OUTSIDE_HINT) : locateAddress(s));
});
