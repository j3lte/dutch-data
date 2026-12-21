import { describe, expect, test } from "bun:test";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { forecastTool } from "../../../src/sources/lucht/forecast.ts";
import { drive, json, runDriven, runDrivenExit, world, type Route } from "../../support/effect.ts";
import { atNow, callE, viaRunner, type Obj } from "./call.ts";
import { fixture } from "./helpers.ts";

/** The five /concentrations answers (fixtures trimmed to the live shape) and the Locatieserver for the Dam. */
function modelRoute(only?: Route): Route {
  return (u, c) => {
    if (u.pathname === "/open_api/concentrations") return only ? only(u, c) : json(fixture(`concentrations-${u.searchParams.get("formula")}.json`));
    return u.hostname === "api.pdok.nl" ? json({ response: { numFound: 1, start: 0, docs: u.search.includes("Xyzzyville") ? [] : [{ type: "adres", weergavenaam: "Dam 1, 1012JS Amsterdam", centroide_ll: "POINT(4.8926 52.3731)", gemeentecode: "0363" }] } }) : undefined;
  };
}

const run = (input: Obj, route: Route = modelRoute()) => runDriven(atNow(callE(forecastTool, input)), { route });
const concentrationCalls = () => world().calls.filter((c) => new URL(c.url).pathname === "/open_api/concentrations");

describe("lucht_forecast: schema", () => {
  test("accepts the documented examples, requires plaats", async () => {
    const schema = inputJsonSchema(forecastTool.parameters) as { required?: string[]; properties: Record<string, { description?: string }> };
    expect(schema.required).toEqual(["plaats"]);
    expect(schema.properties.plaats?.description).toBeTruthy();
    for (const plaats of ["Dam 1, Amsterdam", "52.37,4.89", "3511AB"]) {
      expect(((await run({ plaats })).uren as unknown[]).length).toBe(4);
    }
  });

  test("description is short and names the sibling", () => {
    expect(forecastTool.description.length).toBeLessThan(300);
    expect(forecastTool.description).toContain("lucht_now");
  });
});

describe("lucht_forecast: output", () => {
  test("rows per hour: ceil + klasse, 2-decimal model value, 1-decimal stoffen; finished hours dropped", async () => {
    const r = await run({ plaats: "Dam 1, Amsterdam" });
    expect(r.eenheid).toBe("µg/m³");
    expect(r.bronvermelding).toBe("bron: www.luchtmeetnet.nl");
    expect(r.notities).toEqual([expect.stringContaining("RIVM model (OPS + TREDM, 125 m grid), not a measurement")]);
    expect(r.tijdNotitie).toContain("tijd = start of the hour");
    expect(r.lkiNotitie).toContain("LKI");
    expect(r.plaats).toMatchObject({ lat: expect.any(Number), lon: expect.any(Number) });
    // now is 10:30 UTC: the stamp is the START of the hour, so 10:00 UTC (11:00 local) is the current hour and the
    // 09:00 UTC row (its hour ended at 10:00) is dropped
    expect(r.uren).toEqual([
      { tijd: "2099-12-21T11:00:00+01:00", lki: 4, lkiBerekend: 4, klasse: "matig", NO2: 25.6, O3: 35, PM10: 11.5, PM25: 6 },
      { tijd: "2099-12-21T12:00:00+01:00", lki: 5, lkiBerekend: 4.01, klasse: "matig", NO2: 31.3, O3: 30, PM10: 12.3, PM25: 6.1 },
      { tijd: "2099-12-21T13:00:00+01:00", lki: 7, lkiBerekend: 6.9, klasse: "onvoldoende", NO2: 40, O3: 28.5, PM10: 13.8, PM25: 7 },
      { tijd: "2099-12-21T14:00:00+01:00", lki: 8, lkiBerekend: 7.5, klasse: "onvoldoende", NO2: 44.4, O3: 20.3, PM10: 14, PM25: 8 },
    ]);
    // the two O3 rows from November are gone
    expect(JSON.stringify(r.uren)).not.toContain("2099-11-23");
  });

  test("five calls with uppercase formulas and the point at 4 decimals, then cached for a second call", async () => {
    await run({ plaats: "Dam 1, Amsterdam" });
    const calls = concentrationCalls().map((c) => new URL(c.url).searchParams);
    expect(calls.map((p) => p.get("formula")).sort()).toEqual(["LKI", "NO2", "O3", "PM10", "PM25"]);
    for (const p of calls) {
      expect(p.get("latitude")).toMatch(/^\d+\.\d{1,4}$/);
      expect(p.get("longitude")).toMatch(/^\d+\.\d{1,4}$/);
    }
    expect(new URL(concentrationCalls()[0]?.url ?? "").search).toMatch(/^\?formula=[A-Z0-9]+&latitude=/);
  });

  test("a second call at the same point is served from the cache", async () => {
    const { testSession } = await import("../../support/effect.ts");
    const s = testSession({ route: modelRoute(), clock: "test" });
    try {
      await s.run(drive(atNow(callE(forecastTool, { plaats: "Dam 1, Amsterdam" }))));
      const n = concentrationCalls().length;
      await s.run(drive(atNow(callE(forecastTool, { plaats: "Dam 1, Amsterdam" }))));
      expect(n).toBe(5);
      expect(concentrationCalls()).toHaveLength(5);
    } finally {
      await s.dispose();
    }
  });

  test("a missing formula leaves nulls in its column (the other four still answer)", async () => {
    const route = modelRoute((u) => (u.searchParams.get("formula") === "PM10" ? json({ data: [] }) : json(fixture(`concentrations-${u.searchParams.get("formula")}.json`))));
    const r = await run({ plaats: "Dam 1, Amsterdam" }, route);
    const rows = r.uren as Obj[];
    expect(rows).toHaveLength(4);
    expect(rows.every((x) => x.PM10 === null && typeof x.NO2 === "number")).toBe(true);
  });

  test("renders as one tabular TOON block", async () => {
    const out = await runDriven(atNow(viaRunner(forecastTool, { plaats: "Dam 1, Amsterdam" }, "toon")), { route: modelRoute() });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("uren[4]{tijd,lki,lkiBerekend,klasse,NO2,O3,PM10,PM25}:");
  });
});

describe("lucht_forecast: errors", () => {
  test("all five empty (a point outside the Netherlands) is an input error", async () => {
    const out = await runDriven(atNow(viaRunner(forecastTool, { plaats: "Dam 1, Amsterdam" })), { route: modelRoute(() => json({ data: [] })) });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("no model values for this point; only inside the Netherlands");
  });

  test("only stale rows left counts as empty", async () => {
    const out = await runDriven(atNow(viaRunner(forecastTool, { plaats: "Dam 1, Amsterdam" })), { route: modelRoute(() => json({ data: [{ formula: "X", value: 1, timestamp_measured: "2099-11-23T05:00:00+00:00" }] })) });
    expect(out.isError).toBe(true);
  });

  test("an empty answer is not stored: the next call asks again", async () => {
    const { testSession } = await import("../../support/effect.ts");
    const s = testSession({ route: modelRoute(() => json({ data: [] })), clock: "test" });
    try {
      await s.runExit(drive(atNow(callE(forecastTool, { plaats: "Dam 1, Amsterdam" }))));
      const n = concentrationCalls().length;
      await s.runExit(drive(atNow(callE(forecastTool, { plaats: "Dam 1, Amsterdam" }))));
      expect(concentrationCalls().length).toBe(2 * n);
    } finally {
      await s.dispose();
    }
  });

  test("an upstream error is an isError result naming the source", async () => {
    const out = await runDriven(atNow(viaRunner(forecastTool, { plaats: "Dam 1, Amsterdam" })), { route: modelRoute(() => json({ reason: "boom" }, 500)) });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("lucht upstream error");
  });

  test("an upstream error fails with UpstreamError on the handler", async () => {
    const exit = await runDrivenExit(atNow(callE(forecastTool, { plaats: "Dam 1, Amsterdam" })), { route: modelRoute(() => json({}, 500)) });
    expect(exit._tag).toBe("Failure");
  });

  test("an unknown place is an input error from locate", async () => {
    const out = await runDriven(atNow(viaRunner(forecastTool, { plaats: "Xyzzyville" })), { route: modelRoute() });
    expect(out.isError).toBe(true);
  });
});
