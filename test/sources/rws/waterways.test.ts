import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { FIS } from "../../../src/sources/shared/fis.ts";
import { findWaterwayObjects } from "../../../src/sources/rws/waterways.ts";
import { json, runDriven, world } from "../../support/effect.ts";
import type { Route } from "../../support/effect.ts";

function b(Id: number, Name: string, FairwayId: number, lon: number, lat: number, extra: Record<string, unknown> = {}) {
  return { Id, Name, FairwayId, Geometry: `POINT (${lon} ${lat})`, City: "X", CanOpen: true, ...extra };
}

const LISTS: Record<string, unknown[]> = {
  bridge: [
    b(1, "Erasmusbrug", 10, 4.4868, 51.9093, { OperatingTimesId: 77 }),
    b(2, "Spoorbrug Venlo", 20, 6.17, 51.37),
    b(3, "Maasbrug Roermond", 21, 5.98, 51.19),
    b(4, "Brug ver weg", 30, 6.5, 53.2),
  ],
  lock: [b(50, "Sluis Born", 21, 5.8, 51.03, { OperatingTimesId: 88 })],
  chamber: [b(60, "Sluiskolk Born 1", 21, 5.8, 51.03, { ParentId: 50 })],
  fairway: [
    { Id: 10, Name: "Nieuwe Maas" },
    { Id: 20, Name: "Maas" },
    { Id: 21, Name: "Maas" },
    { Id: 30, Name: "Van Starkenborghkanaal" },
  ],
  operatingtimes: [
    { Id: 77, Name: "Erasmus", NormalSchedules: [{ From: "--01-01", Mon: { OperatingTimes: [{ FromTime: "00:00", ToTime: "23:59" }] } }] },
    { Id: 88, Name: "Born", NormalSchedules: [] },
  ],
};

const route: Route = (u) => {
  if (u.hostname === "api.pdok.nl") return json({ response: { numFound: 1, docs: [{ type: "woonplaats", weergavenaam: "Rotterdam", centroide_ll: "POINT(4.48 51.92)" }] } });
  if (!u.href.startsWith(FIS)) return undefined;
  if (u.pathname.endsWith("/geogeneration")) return json({ GeoGeneration: 1 });
  const type = u.pathname.split("/").pop() ?? "";
  const all = LISTS[type] ?? [];
  return json({ TotalCount: all.length, Result: all });
};

function typesFetched(): string[] {
  return world().calls.map((c) => new URL(c.url).pathname.split("/").pop() ?? "").filter((t) => t !== "geogeneration");
}

describe("findWaterwayObjects", () => {
  test("vaarweg 'Maas' matches every fairway of that name, not only the first", async () => {
    const r = await runDriven(findWaterwayObjects({ soort: "brug", vaarweg: "maas", metBedieningstijden: false, limit: 20 }), { route });
    expect(r.objecten.map((o) => o.naam).sort()).toEqual(["Maasbrug Roermond", "Spoorbrug Venlo"]);
    expect(r.objecten.every((o) => o.vaarweg === "Maas")).toBe(true);
  });

  test("naam: query tokens are name-token prefixes; output has the fairway name", async () => {
    const r = await runDriven(findWaterwayObjects({ soort: "brug", naam: "erasmus", metBedieningstijden: false, limit: 20 }), { route });
    expect(r.objecten).toEqual([{ id: 1, naam: "Erasmusbrug", vaarweg: "Nieuwe Maas", plaats: "X", lat: 51.9093, lon: 4.4868, kanOpenen: true, afstandBediend: null, telefoon: null }]);
    expect(typesFetched()).not.toContain("operatingtimes");
  });

  test("bij: nearest first with afstandKm, farther than 25 km dropped", async () => {
    const r = await runDriven(findWaterwayObjects({ soort: "brug", bij: "Rotterdam", metBedieningstijden: false, limit: 20 }), { route });
    expect(r.bij).toMatchObject({ naam: expect.any(String) });
    expect(r.objecten.map((o) => [o.naam, o.afstandKm])).toEqual([["Erasmusbrug", 1.3]]);
  });

  test("metBedieningstijden: one operatingtimes list, hours on the object", async () => {
    const r = await runDriven(findWaterwayObjects({ soort: "brug", naam: "erasmusbrug", metBedieningstijden: true, limit: 20 }), { route });
    expect(r.objecten[0]?.bedieningstijden?.seizoenen[0]?.ma).toEqual(["00:00-23:59"]);
    expect(typesFetched().filter((t) => t === "operatingtimes")).toHaveLength(1);
  });

  test("a chamber takes its lock's hours (ParentId)", async () => {
    const r = await runDriven(findWaterwayObjects({ soort: "kolk", naam: "born", metBedieningstijden: true, limit: 20 }), { route });
    expect(r.objecten[0]?.bedieningstijden?.naam).toBe("Born");
  });

  test("no naam, vaarweg or bij: input error", async () => {
    const e = await runDriven(Effect.flip(findWaterwayObjects({ soort: "sluis", metBedieningstijden: false, limit: 20 })), { route });
    expect(e).toBeInstanceOf(ToolInputError);
  });

  test("vaarweg by part of one name; a part of several names lists them; none: input error", async () => {
    const r = await runDriven(findWaterwayObjects({ soort: "brug", vaarweg: "Starkenborgh", metBedieningstijden: false, limit: 20 }), { route });
    expect(r.objecten.map((o) => o.naam)).toEqual(["Brug ver weg"]);
    const e = await runDriven(Effect.flip(findWaterwayObjects({ soort: "brug", vaarweg: "ma", metBedieningstijden: false, limit: 20 })), { route });
    expect(e.message).toContain("Maas");
    expect(e.message).toContain("Nieuwe Maas");
    const none = await runDriven(Effect.flip(findWaterwayObjects({ soort: "brug", vaarweg: "Amstel", metBedieningstijden: false, limit: 20 })), { route });
    expect(none).toBeInstanceOf(ToolInputError);
  });
});

describe("findWaterwayObjects: url", () => {
  test("vaarweginformatie.nl, after bron, also when nothing matches", async () => {
    const r = await runDriven(findWaterwayObjects({ soort: "brug", naam: "erasmus", metBedieningstijden: false, limit: 20 }), { route });
    expect(r.url).toBe("https://www.vaarweginformatie.nl");
    expect(Object.keys(r).indexOf("url")).toBe(Object.keys(r).indexOf("bron") + 1);
    const none = await runDriven(findWaterwayObjects({ soort: "brug", naam: "bestaatniet", metBedieningstijden: false, limit: 20 }), { route });
    expect(none.url).toBe("https://www.vaarweginformatie.nl");
  });
});

describe("findWaterwayObjects: a bij place that stands in", () => {
  test("a town for an unknown street is flagged", async () => {
    const r = await runDriven(findWaterwayObjects({ soort: "brug", bij: "Nergensweg Rotterdam", metBedieningstijden: false, limit: 20 }), { route });
    expect(r.bij).toEqual({ naam: "Rotterdam", benadering: true });
  });
});
