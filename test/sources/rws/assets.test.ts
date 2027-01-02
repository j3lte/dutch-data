import { describe, expect, test } from "bun:test";
import { findAssets } from "../../../src/sources/rws/assets.ts";
import { json, runDriven, world } from "../../support/effect.ts";
import type { FetchCall, Route } from "../../support/effect.ts";

const SQUARE = "MULTIPOLYGON(((5.0 52.0,5.2 52.0,5.2 52.2,5.0 52.2,5.0 52.0)))";

function form(c: FetchCall | undefined): URLSearchParams {
  return new URLSearchParams(c?.body ?? "");
}

function diskCalls(): URLSearchParams[] {
  return world().calls.filter((c) => c.url.includes("/disk_beheerobjecten/")).map(form);
}

function obj(naam: string, lon: number, lat: number, extra: Record<string, unknown> = {}) {
  return { attributes: { naam, complex_naam: "C", route: "A7", beheerder: "RWS MN / MN District Noord", relatie_tot_weg: "in RW     ", stichtingsjaar: 1932, ...extra }, geometry: { x: lon, y: lat } };
}

function route(features: unknown[], count = 7, more = false): Route {
  return (u, call) => {
    if (u.hostname === "api.pdok.nl") {
      const q = u.searchParams.get("q") ?? "";
      if (u.searchParams.get("fl")?.includes("geometrie_ll")) return json({ response: { numFound: 1, docs: [{ type: "gemeente", weergavenaam: "Gemeente Utrecht", geometrie_ll: SQUARE }] } });
      return json({ response: { numFound: 1, docs: [{ type: "woonplaats", weergavenaam: q, centroide_ll: "POINT(5.1 52.1)" }] } });
    }
    if (!u.pathname.includes("/disk_beheerobjecten/MapServer/")) return undefined;
    return json(form(call).get("returnCountOnly") ? { count } : { features, exceededTransferLimit: more });
  };
}

describe("findAssets", () => {
  test("alleenAantal with wegnummer: one count request on the layer, route unpadded", async () => {
    const r = await runDriven(findAssets({ soort: "brug_beweegbaar", wegnummer: "a07", alleenAantal: true, limit: 20 }), { route: route([], 3) });
    expect(r).toMatchObject({ soort: "brug_beweegbaar", aantal: 3, objecten: [] });
    expect(world().calls).toHaveLength(1);
    expect(world().calls[0]?.url).toContain("/disk_beheerobjecten/MapServer/4/query");
    expect(diskCalls()[0]?.get("where")).toBe("route='A7'");
    expect(diskCalls()[0]?.get("returnCountOnly")).toBe("true");
  });

  test("list: count plus first page; padded text trimmed, 'naam onbekend' is null", async () => {
    const r = await runDriven(findAssets({ soort: "viaduct", wegnummer: "A2", alleenAantal: false, limit: 2 }), {
      route: route([obj("Viaduct Zevenboompjes", 5.100000123, 52.10000049), obj("naam onbekend", 5.11, 52.11)], 299),
    });
    expect(r.aantal).toBe(299);
    expect(r.objecten[0]).toEqual({ naam: "Viaduct Zevenboompjes", complex: "C", route: "A7", beheerder: "RWS MN / MN District Noord", relatieTotWeg: "in RW", bouwjaar: 1932, lat: 52.1, lon: 5.1 });
    expect(r.objecten[1]?.naam).toBeNull();
    const list = diskCalls().find((f) => !f.get("returnCountOnly"));
    expect(list?.get("resultRecordCount")).toBe("2");
    expect(list?.get("returnGeometry")).toBe("true");
  });

  test("gemeente: envelope sent, a point inside the box but outside the boundary is not counted", async () => {
    const inside = obj("Binnen", 5.1, 52.1);
    const outside = obj("Buiten", 5.25, 52.1); // inside a wider envelope only
    const r = await runDriven(findAssets({ soort: "viaduct", gemeente: "Utrecht", alleenAantal: false, limit: 20 }), { route: route([inside, outside]) });
    expect(r.aantal).toBe(1);
    expect(r.objecten.map((o) => o.naam)).toEqual(["Binnen"]);
    expect(diskCalls()[0]?.get("geometry")).toBe("5,52,5.2,52.2");
    expect(diskCalls().some((f) => f.get("returnCountOnly"))).toBe(false);
  });

  test("bij: sorted by distance with afstandKm, farther than 10 km dropped", async () => {
    const r = await runDriven(findAssets({ soort: "gemaal", bij: "Houten", alleenAantal: false, limit: 20 }), {
      route: route([obj("Ver", 5.2, 52.1), obj("Dichtbij", 5.101, 52.1), obj("Te ver", 5.5, 52.1)]),
    });
    expect(r.gebied).toBeString();
    expect(r.objecten.map((o) => [o.naam, o.afstandKm])).toEqual([
      ["Dichtbij", 0.1],
      ["Ver", 6.8],
    ]);
    expect(r.aantal).toBe(2);
  });

  test("the page cap reached in a gemeente: let note that the count is a lower bound", async () => {
    const r = await runDriven(findAssets({ soort: "viaduct", gemeente: "Utrecht", alleenAantal: true, limit: 20 }), { route: route([obj("Binnen", 5.1, 52.1)], 7, true) });
    expect(diskCalls()).toHaveLength(5);
    expect(r.let?.[0]).toContain("at least");
  });
});

describe("findAssets: url", () => {
  const DISK = "https://data.overheid.nl/dataset/53851-disk-beheerobjecten";
  test("count only, list, in a gemeente and near a place", async () => {
    const o = { soort: "viaduct", alleenAantal: false, limit: 2 } as const;
    expect((await runDriven(findAssets({ ...o, alleenAantal: true }), { route: route([], 3) })).url).toBe(DISK);
    const listed = await runDriven(findAssets(o), { route: route([obj("V", 5.1, 52.1)], 1) });
    expect(listed.url).toBe(DISK);
    expect(Object.keys(listed).indexOf("url")).toBe(Object.keys(listed).indexOf("bron") + 1);
    expect((await runDriven(findAssets({ ...o, gemeente: "Utrecht" }), { route: route([obj("V", 5.1, 52.1)]) })).url).toBe(DISK);
    expect((await runDriven(findAssets({ ...o, bij: "Utrecht" }), { route: route([obj("V", 5.1, 52.1)]) })).url).toBe(DISK);
  });
});
