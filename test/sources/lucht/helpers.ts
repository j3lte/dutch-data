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
