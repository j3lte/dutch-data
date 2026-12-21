import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { runDriven, world, json, type Route } from "../../support/effect.ts";
import { pdok, docs } from "../pdok/helpers.ts";
import { callE, knmiRoute, NOW, notes } from "./fake.ts";

const AREA_FL = "type,weergavenaam,geometrie_ll";
function square(name: string, w: number, s: number, e: number, n: number): Route {
  return (u) => {
    if (u.hostname !== "api.pdok.nl" || u.searchParams.get("fl") !== AREA_FL) return undefined;
    return docs({ type: "provincie", weergavenaam: name, geometrie_ll: `POLYGON((${w} ${s},${e} ${s},${e} ${n},${w} ${n},${w} ${s}))` });
  };
}

function run(input: Record<string, unknown>, extra: Route = () => undefined) {
  const k = knmiRoute();
  return runDriven(callE("knmi_stations", input), { route: (u, c) => extra(u, c) ?? pdok(u, c) ?? k(u, c) });
}

const list = (r: Record<string, unknown>) => r.stations as Record<string, unknown>[];

describe("knmi_stations", () => {
  test("all stations by code, one flat uniform row each, no afstandKm", async () => {
    const r = await run({});
    expect(list(r)).toHaveLength(51);
    expect(list(r).map((s) => s.code as number)).toEqual([...list(r).map((s) => s.code as number)].sort((a, b) => a - b));
    expect(list(r).every((s) => !("afstandKm" in s))).toBe(true);
    expect(new Set(list(r).map((s) => Object.keys(s).join()))).toHaveProperty("size", 1);
    expect(list(r).find((s) => s.code === 260)).toEqual({
      code: 260,
      naam: "De Bilt",
      lat: 52.1,
      lon: 5.18,
      hoogteM: 1.9,
      provincie: "Utrecht",
      sinds: 1901,
      tot: null,
      actief: true,
      meet: "temperatuur,neerslag,zon,wind,luchtdruk,vocht,bewolking,straling,verdamping",
    });
    expect(r.bron).toBe("https://www.daggegevens.knmi.nl/klimatologie/daggegevens?stns=ALL&vars=TG:RH:SQ:FG:PG:UG:NG:Q:EV24&start=20261209&end=20261219");
    expect(world().calls.filter((c) => c.url.includes("knmi.nl"))).toHaveLength(1);
  });

  test("a closed station is listed with its last year", async () => {
    const r = await run({ zoek: "valkenburg" });
    expect(list(r)).toMatchObject([{ code: 210, actief: false, tot: 2016, meet: "" }]);
  });

  test("zoek matches the name or the code", async () => {
    expect(list(await run({ zoek: "bilt" })).map((s) => s.code)).toEqual([260]);
    expect(list(await run({ zoek: "380" })).map((s) => s.code)).toEqual([380]);
  });

  test("bij: nearest first, afstandKm on every row, 10 by default", async () => {
    const r = await run({ bij: "Dam 1, Amsterdam" });
    expect(list(r)).toHaveLength(10);
    const d = list(r).map((s) => s.afstandKm as number);
    expect(d).toEqual([...d].sort((a, b) => a - b));
    expect(r.plaats).toContain("Dam");
    expect(notes(r)).toContain("41 more stations");
  });

  test("limit", async () => {
    expect(list(await run({ limit: 3 }))).toHaveLength(3);
  });

  test("gebied: only stations inside the polygon", async () => {
    const r = await run({ gebied: "provincie Limburg" }, square("Provincie Limburg", 5.5, 50.7, 6.3, 51.8));
    const codes = list(r).map((s) => s.code);
    expect(codes).toContain(380);
    expect(codes).not.toContain(260);
    expect(r.gebied).toBe("Provincie Limburg");
  });

  test("gebied with no station inside: empty list and a pointer to bij", async () => {
    const r = await run({ gebied: "gemeente Terschelling" }, square("Gemeente Terschelling", 0.1, 50, 0.2, 50.1));
    expect(list(r)).toEqual([]);
    expect(notes(r)).toContain("use bij");
  });

  test("upstream 500 is a failure, not a defect", async () => {
    const e = await runDriven(Effect.flip(callE("knmi_stations")), { route: () => json({}, 500) });
    expect(JSON.stringify(e)).toContain("UpstreamError");
  });

  test("the station list survives KNMI being down the next day (fixed cache key)", async () => {
    let down = false;
    const k = knmiRoute();
    const route: Route = (u, c) => (down ? json({}, 500) : k(u, c));
    const [fresh, stale] = await runDriven(
      Effect.gen(function* () {
        const a = yield* callE("knmi_stations");
        down = true;
        yield* TestClock.adjust("30 hours");
        // a day later the profile window (and so the URL) moved on; only the fixed key still finds the stored list
        const b = yield* callE("knmi_stations", {}, NOW + 30 * 3_600_000);
        return [a, b] as const;
      }),
      { route },
    );
    expect(list(stale)).toEqual(list(fresh));
  });
});
