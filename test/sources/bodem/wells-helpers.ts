/** Shared by the bodem well and groundwater tests: fixtures, small synthetic PDOK OGC answers and a fake route table. */
import { readFileSync } from "node:fs";
import { json, text, type Route } from "../../support/effect.ts";

export function fixtureText(name: string): string {
  return readFileSync(new URL(`../../fixtures/bodem/${name}`, import.meta.url), "utf8");
}

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(fixtureText(name)) as T;
}

export const PUNT = { lat: 52.09, lon: 5.12 };
/** 2026-12-25 in Amsterdam: a series runs when its last date is 2025-12-25 or later. */
export const NOW = Date.parse("2026-12-25T11:00:00Z");

type Props = Record<string, unknown>;

export interface Feature {
  properties: Props;
  geometry: { type: "Point"; coordinates: [number, number] } | null;
}

export interface Collections {
  gld: Feature[];
  tube: Feature[];
  gmw: Feature[];
}

/** Degrees of latitude per metre, near enough for tests a few hundred metres apart. */
const DEG_M = 1 / 111_195;

function point(northM: number, eastM = 0): Feature["geometry"] {
  return { type: "Point", coordinates: [PUNT.lon + (eastM * DEG_M) / Math.cos((PUNT.lat * Math.PI) / 180), PUNT.lat + northM * DEG_M] };
}

export interface TubeSpec {
  n: number;
  top: number | null;
  bottom?: number | null;
  /** Series of this tube as [bro id, first date, last date]; none for a tube without a series. */
  series?: readonly (readonly [string, string | null, string | null])[];
}

export interface WellSpec {
  pk: number;
  northM: number;
  eastM?: number;
  maaiveld?: number | null;
  reference?: string;
  functie?: string;
  removed?: boolean;
  /** `under_review_time` of the well, and of the series named here. */
  wellReview?: boolean;
  seriesReview?: readonly string[];
  tubes: readonly TubeSpec[];
}

const REVIEW = "2026-05-01T00:00:00+02:00";

/** The three collections of some wells, joined the way PDOK joins them. */
export function collections(wells: readonly WellSpec[]): Collections {
  const out: Collections = { gld: [], tube: [], gmw: [] };
  for (const w of wells) {
    const geometry = point(w.northM, w.eastM);
    out.gmw.push({
      geometry,
      properties: { gm_gmw_pk: w.pk, bro_id: `GMW${w.pk}`, local_vertical_reference_point: w.reference ?? "NAP", ground_level_position: w.maaiveld === undefined ? 2 : w.maaiveld, initial_function: w.functie ?? "stand", deregistration_time: w.removed ? "2025-01-01T00:00:00+01:00" : null, owner: "00000000", under_review_time: w.wellReview ? REVIEW : null },
    });
    for (const t of w.tubes) {
      const pk = w.pk * 100 + t.n;
      out.tube.push({ geometry, properties: { gm_gmw_monitoringtube_pk: pk, gm_gmw_fk: w.pk, gmw_bro_id: `GMW${w.pk}`, tube_number: t.n, screen_top_position: t.top, screen_bottom_position: t.bottom ?? (t.top === null ? null : t.top - 1) } });
      for (const [bro, first, last] of t.series ?? []) {
        out.gld.push({ geometry, properties: { gm_gld_pk: out.gld.length + 1, gm_gmw_monitoringtube_fk: pk, bro_id: bro, quality_regime: "IMBRO", research_first_date: first, research_last_date: last, number_of_observations: 7, delivery_accountable_party: "00000000", under_review_time: w.seriesReview?.includes(bro) ? REVIEW : null } });
      }
    }
  }
  return out;
}

export function featureCollection(features: readonly unknown[], next = false): Response {
  return json({ type: "FeatureCollection", features, links: [{ rel: "self", href: "x" }, ...(next ? [{ rel: "next", href: "y" }] : [])] });
}

const NAMES = { gm_gld: "gld", gm_gmw_monitoringtube: "tube", gm_gmw: "gmw" } as const;

function collectionOf(url: URL): keyof Collections | undefined {
  const name = /\/collections\/(gm_[a-z_]+)\/items$/.exec(url.pathname)?.[1];
  return NAMES[name as keyof typeof NAMES];
}

/** A bbox route over `c`; `next` marks one collection as cut off. */
export function areaRoute(c: Collections, next?: keyof Collections): Route {
  return (u) => {
    const name = collectionOf(u);
    return name && u.searchParams.has("bbox") ? featureCollection(c[name], next === name) : undefined;
  };
}

/** The query parameters PDOK can filter on, as its queryables said on 2026-12-25. */
const FILTERS = ["bro_id", "gm_gld_pk", "gm_gmw_monitoringtube_pk", "gm_gmw_pk", "gm_gmw_fk"];

function inBox(f: Feature, bbox: string): boolean {
  const [minLon = 0, minLat = 0, maxLon = 0, maxLat = 0] = bbox.split(",").map(Number);
  const [lon = 0, lat = 0] = f.geometry?.coordinates ?? [];
  return lon >= minLon && lon <= maxLon && lat >= minLat && lat <= maxLat;
}

/**
 * Filtered lookups over `c`, as groundwater asks them, plus the series CSV. `uit` is the answer to the inverse status
 * filter (the rejected and undecided values).
 */
export function lookupRoute(c: Collections, csv: string | undefined, uit: string = csvOf([])): Route {
  return (u) => {
    if (u.hostname === "publiek.broservices.nl") {
      if (csv === undefined) return json({ title: "The requested resource cannot be found.", errorCode: 404 }, 404);
      return text(u.searchParams.get("filterOnStatusQualityControl") === "onbeslist,afgekeurd" ? uit : csv, 200, "text/csv");
    }
    const name = collectionOf(u);
    if (!name) return undefined;
    const bbox = u.searchParams.get("bbox");
    if (bbox) return featureCollection(c[name].filter((f) => inBox(f, bbox)));
    const filters = FILTERS.filter((f) => u.searchParams.has(f));
    if (filters.length !== 1) return text("unexpected filter", 400);
    const key = filters[0] as string;
    return featureCollection(c[name].filter((f) => String(f.properties[key]) === u.searchParams.get(key)));
  };
}

/** The recorded metadata of GLD000000013726 (tube 2 of GMW000000005035, ground level 5.57 m NAP). */
export function recorded13726(): Collections {
  const of = (name: string) => fixture<{ features: Feature[] }>(`gm-13726-${name}.json`).features;
  // the tube lookups by pk and by well answer from one list: the well's list holds both tubes
  return { gld: of("gld"), tube: of("tubes"), gmw: of("gmw") };
}

const HEADER = "Tijdstip,Voorlopige Waarde [m],Voorlopige Opmerking,Beoordeelde Waarde [m],Beoordeelde Opmerking,Controle Waarde [m],Controle Opmerking,Onbekend Waarde [m],Onbekend Opmerking";

export interface Reading {
  t: string;
  v?: number;
  vNote?: string;
  b?: number;
  bNote?: string;
  c?: number;
  o?: number;
  oNote?: string;
}

/** A series CSV as BRO writes it. */
export function csvOf(readings: readonly Reading[]): string {
  const rows = readings.map((r) => [r.t, r.v ?? "", r.vNote ?? "", r.b ?? "", r.bNote ?? "", r.c ?? "", "", r.o ?? "", r.oNote ?? ""].join(","));
  return `${[HEADER, ...rows].join("\r\n")}\r\n`;
}
