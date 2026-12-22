/** `benadering` with `bij`: every knmi tool says when PDOK found another name than the one asked for. */
import { describe, expect, test } from "bun:test";
import { runDriven, type Route } from "../../support/effect.ts";
import { docs } from "../pdok/helpers.ts";
import { callE, knmiRoute } from "./fake.ts";
import { rainRoute } from "./rain-fake.ts";

const HOUTEN = { type: "woonplaats", weergavenaam: "Houten, Houten, Utrecht", centroide_ll: "POINT(5.17 52.03)", gemeentecode: "0321" };

/** PDOK knows one place, whatever is asked; it has no postcodes. */
const houten: Route = (u) => {
  if (u.hostname !== "api.pdok.nl") return undefined;
  return u.searchParams.get("fq")?.startsWith("type:postcode") ? docs() : docs(HOUTEN);
};

const CALLS: [string, Record<string, unknown>][] = [
  ["knmi_daily", { van: "2026-12-10", tot: "2026-12-12" }],
  ["knmi_daily", { van: "2025-01-01", tot: "2025-01-05" }],
  ["knmi_hourly", { van: "2026-12-10", tot: "2026-12-10" }],
  ["knmi_summary", { van: "2025-12", per: "periode" }],
  ["knmi_rain", { van: "2024-07" }],
  ["knmi_stations", { limit: 1 }],
  ["knmi_stations", { limit: 1, netwerk: "neerslag" }],
];

function call(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const [rain, knmi] = [rainRoute(), knmiRoute()];
  return runDriven(callE(name, input), { route: (u, c) => houten(u, c) ?? rain(u, c) ?? knmi(u, c) });
}

describe("bij", () => {
  test.each(CALLS)("%s %j: benadering only when the place found has another name", async (name, input) => {
    const other = await call(name, { ...input, bij: "Hout" });
    expect([other.plaats, other.benadering]).toEqual([HOUTEN.weergavenaam, true]);
    const same = await call(name, { ...input, bij: "Houten" });
    expect(same.plaats).toBe(HOUTEN.weergavenaam);
    expect(same).not.toHaveProperty("benadering");
  });
});
