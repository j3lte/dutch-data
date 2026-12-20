import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { parseRoad, roadInfo, speedOf } from "../../../src/sources/rws/roads.ts";
import { json, runDriven, world } from "../../support/effect.ts";
import type { FetchCall, Route } from "../../support/effect.ts";

function form(c: FetchCall | undefined): URLSearchParams {
  return new URLSearchParams(c?.body ?? "");
}

function callsTo(path: string): URLSearchParams[] {
  return world().calls.filter((c) => c.url.includes(path)).map(form);
}

const STATS = {
  features: [
    { attributes: { wegbehnaam: "WNN District Zuid", minb: 30.418, maxb: 37.383, mine: 30.5, maxe: 37.2, n: 20 } },
    { attributes: { wegbehnaam: "MN District Zuid", minb: 37.383, maxb: 89.314, mine: 37.4, maxe: 89.2, n: 300 } },
    { attributes: { wegbehnaam: "ZN District Zuid-Oost", minb: 186.425, maxb: 272.77, mine: 186.5, maxe: 272.6, n: 979 } },
  ],
};

const WEGVAKKEN = {
  features: [
    { attributes: { wvk_id: 600125862, beginkm: 47.926, eindkm: 43.857, rpe_code: "L", stt_naam: "Rijksweg A2 Oostzijde", wpsnaam: "Breukelen", gme_naam: "Stichtse Vecht", wegbehnaam: "MN District Zuid" } },
    { attributes: { wvk_id: 255341016, beginkm: 43.853, eindkm: 49.009, rpe_code: "R", stt_naam: "Rijksweg A2 Westzijde", wpsnaam: "Breukelen", gme_naam: "Stichtse Vecht", wegbehnaam: "MN District Zuid" } },
  ],
};

const HECTO = {
  features: [
    { attributes: { wvk_id: 255341016, hectomtrng: 449, afstand: 1038 }, geometry: { x: 4.98633, y: 52.21454 } },
    { attributes: { wvk_id: 255341016, hectomtrng: 450, afstand: 1138 }, geometry: { x: 4.98631550965837, y: 52.213640021486462 } },
    { attributes: { wvk_id: 600125862, hectomtrng: 450, afstand: 2931 }, geometry: { x: 4.987, y: 52.21362 } },
  ],
};

const SPEED_ROW = { maxshd: "100", maxshd_alt: 130, begintijd: 6, eindtijd: 19, van: 0 };
const SPEEDS = {
  features: [
    { attributes: { wvk_id: 255341016, ...SPEED_ROW, naar: 5148 } },
    { attributes: { wvk_id: 255341016, ...SPEED_ROW, naar: 5148 } },
    { attributes: { wvk_id: 600125862, ...SPEED_ROW, naar: 4084 } },
  ],
};

function gdr(o: { wegvakken?: unknown; hecto?: unknown } = {}): Route {
  return (u, call) => {
    const f = form(call);
    if (u.pathname.endsWith("/nwb_wegen/MapServer/2/query")) return json(f.get("outStatistics") ? STATS : (o.wegvakken ?? WEGVAKKEN));
    if (u.pathname.endsWith("/nwb_wegen/MapServer/1/query")) return json(o.hecto ?? HECTO);
    if (u.pathname.endsWith("/maximum_snelheden/MapServer/0/query")) return json(SPEEDS);
    return undefined;
  };
}

describe("parseRoad", () => {
  test.each([
    ["a2", { letter: "A", nr: 2, hmp: "A2", padded: "002" }],
    ["A02", { letter: "A", nr: 2, hmp: "A2", padded: "002" }],
    [" A 2 ", { letter: "A", nr: 2, hmp: "A2", padded: "002" }],
    ["N201", { letter: "N", nr: 201, hmp: "N201", padded: "201" }],
  ])("%p", (input, out) => {
    expect(parseRoad(input)).toEqual(out as ReturnType<typeof parseRoad>);
  });
  test.each(["2", "B2", "A2000", "Ringweg"])("%p is no road number", (input) => {
    expect(parseRoad(input)).toBeNull();
  });
});

describe("speedOf", () => {
  test("daytime limit with an alternative outside the hours", () => {
    expect(speedOf({ maxshd: "100", maxshd_alt: 130, begintijd: 6, eindtijd: 19 })).toEqual({ overdag: 100, buiten: 130, van: "06:00", tot: "19:00" });
  });
  test("one limit all day; NVT and NOA are no limit", () => {
    expect(speedOf({ maxshd: "130", maxshd_alt: null, begintijd: null, eindtijd: null })).toEqual({ altijd: 130 });
    expect(speedOf({ maxshd: "90", maxshd_alt: 0, begintijd: 0, eindtijd: 0 })).toEqual({ altijd: 90 });
    expect(speedOf({ maxshd: "NVT" })).toBeNull();
    expect(speedOf({ maxshd: "NOA" })).toBeNull();
  });
});

describe("roadInfo", () => {
  test("without km: beheerders with their km range, overall range and count", async () => {
    const r = await runDriven(roadInfo({ wegnummer: "a2" }), { route: gdr() });
    expect(r).toMatchObject({ weg: "A2", vanKm: 30.4, totKm: 272.8, wegvakken: 1299 });
    expect("beheerders" in r ? r.beheerders : []).toEqual([
      { naam: "WNN District Zuid", vanKm: 30.4, totKm: 37.4 },
      { naam: "MN District Zuid", vanKm: 37.4, totKm: 89.3 },
      { naam: "ZN District Zuid-Oost", vanKm: 186.4, totKm: 272.8 },
    ]);
    const where = callsTo("/nwb_wegen/MapServer/2/query")[0]?.get("where");
    expect(where).toBe("wegnummer='002' AND wegnr_hmp='A2'");
  });

  test("A2 km 45: one row per carriageway with point, place and time-dependent speed", async () => {
    const r = await runDriven(roadInfo({ wegnummer: "A2", km: 45 }), { route: gdr() });
    if (!("banen" in r)) throw new Error("expected banen");
    expect(r.banen).toEqual([
      { baan: "R", hectometer: 45, lat: 52.21364, lon: 4.98632, straat: "Rijksweg A2 Westzijde", plaats: "Breukelen", gemeente: "Stichtse Vecht", beheerder: "MN District Zuid", maxSnelheid: { overdag: 100, buiten: 130, van: "06:00", tot: "19:00" } },
      { baan: "L", hectometer: 45, lat: 52.21362, lon: 4.987, straat: "Rijksweg A2 Oostzijde", plaats: "Breukelen", gemeente: "Stichtse Vecht", beheerder: "MN District Zuid", maxSnelheid: { overdag: 100, buiten: 130, van: "06:00", tot: "19:00" } },
    ]);
    const where = callsTo("/nwb_wegen/MapServer/2/query")[0]?.get("where") ?? "";
    expect(where).toContain("(beginkm<=45 AND eindkm>=45) OR (beginkm>=45 AND eindkm<=45)");
    // main carriageways only: exits and entries (hecto_lttr a, b, …) cover the same km
    expect(where).toContain("hecto_lttr='#'");
    expect(callsTo("/nwb_wegen/MapServer/1/query")[0]?.get("where")).toBe("wvk_id IN (255341016,600125862) AND hectomtrng>=445 AND hectomtrng<=455");
  });

  test("N2 asks for wegnr_hmp N2, never the A2 that shares wegnummer 002", async () => {
    await runDriven(roadInfo({ wegnummer: "N2", km: 45 }), { route: gdr() });
    const where = callsTo("/nwb_wegen/MapServer/2/query")[0]?.get("where") ?? "";
    expect(where).toContain("wegnummer='002' AND wegnr_hmp='N2'");
    expect(where).not.toContain("'A2'");
  });

  test("no road number: input error with an example", async () => {
    const e = await runDriven(Effect.flip(roadInfo({ wegnummer: "Ringweg" })), { route: gdr() });
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("A2");
    expect(world().calls).toHaveLength(0);
  });

  test("a km outside the road: input error naming the road's range", async () => {
    const e = await runDriven(Effect.flip(roadInfo({ wegnummer: "A2", km: 5 })), { route: gdr({ wegvakken: { features: [] } }) });
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("30.4-272.8");
  });

  test("km on the border of two wegvakken: one row per carriageway, the nearest post", async () => {
    const vak = WEGVAKKEN.features[1] as { attributes: Record<string, unknown> };
    const next = { attributes: { ...vak.attributes, wvk_id: 255341017 } };
    const hecto = { features: [...HECTO.features, { attributes: { wvk_id: 255341017, hectomtrng: 451, afstand: 0 }, geometry: { x: 4.9863, y: 52.2127 } }] };
    const r = await runDriven(roadInfo({ wegnummer: "A2", km: 45 }), { route: gdr({ wegvakken: { features: [...WEGVAKKEN.features, next] }, hecto }) });
    if (!("banen" in r)) throw new Error("expected banen");
    expect(r.banen.map((b) => [b.baan, b.hectometer])).toEqual([
      ["R", 45],
      ["L", 45],
    ]);
  });

  test("no hectometre post within 0.5 km: no rows, a let note says so", async () => {
    const r = await runDriven(roadInfo({ wegnummer: "A2", km: 45 }), { route: gdr({ hecto: { features: [] } }) });
    if (!("banen" in r)) throw new Error("expected banen");
    expect(r.banen).toEqual([]);
    expect(r.let?.[0]).toContain("hectometre");
  });

  test("a km inside the road's range without a wegvak is called a gap, not outside the road", async () => {
    const e = await runDriven(Effect.flip(roadInfo({ wegnummer: "A2", km: 120 })), { route: gdr({ wegvakken: { features: [] } }) });
    expect(e.message).toContain("gap");
    expect(e.message).not.toContain("runs km");
  });
});

describe("roadInfo: url", () => {
  const NWB = "https://data.overheid.nl/dataset/14767-nwb---wegen";
  test("a road summary and a km both carry the NWB dataset url after bron", async () => {
    const s = await runDriven(roadInfo({ wegnummer: "a2" }), { route: gdr() });
    expect(s).toMatchObject({ url: NWB });
    expect(Object.keys(s).indexOf("url")).toBe(Object.keys(s).indexOf("bron") + 1);
    const k = await runDriven(roadInfo({ wegnummer: "A2", km: 45 }), { route: gdr() });
    expect(k).toMatchObject({ url: NWB });
  });
});
