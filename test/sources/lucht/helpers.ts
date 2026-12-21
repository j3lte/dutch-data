/** Shared by the lucht tests: fixtures and a fake Luchtmeetnet route table. */
import { readFileSync } from "node:fs";
import { json, type Route } from "../../support/effect.ts";
import type { Seed } from "../../../src/sources/lucht/stations.ts";

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../fixtures/lucht/${name}`, import.meta.url), "utf8")) as T;
}

export const SEED = fixture<Seed>("stations-seed.json");

/** The fake list (2 pages) and detail answers; `other` answers anything else. */
export function stationsRoute(other: Route = () => undefined): Route {
  return (u, c) => {
    if (u.pathname === "/open_api/stations") return json(fixture(u.searchParams.get("page") === "2" ? "stations-list-2.json" : "stations-list-1.json"));
    const detail = /^\/open_api\/stations\/(NL\d+)$/.exec(u.pathname)?.[1];
    if (detail === "NL10938") return json(fixture("station-detail-NL10938.json"));
    return other(u, c);
  };
}

const pagination = (last: number) => ({ first_page: 1, prev_page: 1, current_page: 1, last_page: last, next_page: 1, page_list: [1] });

export const NOW = Date.parse("2026-12-20T11:20:00Z");

type M = [station: string, formula: string, value: number, endIso: string];

/** A one-page `/measurements` answer. */
export function measurementsBody(rows: readonly M[]) {
  return { pagination: pagination(1), data: rows.map(([station_number, formula, value, end]) => ({ station_number, formula, value, timestamp_measured: end })) };
}

/** A one-page `/lki` answer. */
export function lkiBody(rows: readonly [station: string, value: number, endIso: string][]) {
  return { pagination: pagination(1), data: rows.map(([station_number, value, end]) => ({ station_number, value, timestamp_measured: end })) };
}

export const END10 = "2026-12-20T10:00:00+00:00";
export const END11 = "2026-12-20T11:00:00+00:00";

/** Default now-window answers: NL01493 complete at 11:00 (PM10 -0.4, O3 only at 10:00), NL10636 at 10:00 only. */
export const NOW_ROWS: readonly M[] = [
  ["NL01493", "NO2", 31.5, END11],
  ["NL01493", "PM10", -0.4, END11],
  ["NL01493", "PM25", 8, END11],
  ["NL01493", "O3", 12, END10],
  ["NL01493", "NO2", 40, END10],
  ["NL10636", "NO2", 20, END10],
  ["NL10636", "O3", 30, END10],
  ["NL10636", "SO2", 5, END10],
];
export const NOW_LKI: readonly [string, number, string][] = [
  ["NL01493", 4, END11],
  ["NL01493", 3, END10],
  ["NL10636", 2, END10],
];

/** Fake PDOK free-text answer: a point in Rotterdam. */
export function pdokRoute(lat: number, lon: number): Route {
  return (u) => (u.hostname === "api.pdok.nl" ? json({ response: { numFound: 1, docs: [{ type: "woonplaats", weergavenaam: "Rotterdam", centroide_ll: `POINT(${lon} ${lat})`, gemeentecode: "0599" }] } }) : undefined);
}

export interface WindowRoute {
  route: Route;
  hits: () => { measurements: number; lki: number };
}

/** Stations + measurements + lki + pdok. `m`/`l` may be replaced; `fail` makes the windows answer 500. */
export function nowRoute(o: { m?: readonly M[]; l?: readonly [string, number, string][]; fail?: () => boolean; pdok?: [number, number] } = {}): WindowRoute {
  const hits = { measurements: 0, lki: 0 };
  const route: Route = (u, c) => {
    if (u.pathname === "/open_api/measurements" || u.pathname === "/open_api/lki") {
      const isM = u.pathname.endsWith("measurements");
      if (isM) hits.measurements++;
      else hits.lki++;
      if (o.fail?.()) return new Response("down", { status: 500 });
      return json(isM ? measurementsBody(o.m ?? NOW_ROWS) : lkiBody(o.l ?? NOW_LKI));
    }
    return pdokRoute(...(o.pdok ?? [51.9, 4.45]))(u, c) ?? stationsRoute()(u, c);
  };
  return { route, hits: () => ({ ...hits }) };
}
