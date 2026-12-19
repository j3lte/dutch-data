import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Clock, Effect } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { buildIndex, resolveLocation, searchLocations } from "../../../src/sources/rws/catalog.ts";
import { catalog } from "../../../src/sources/rws/ddapi.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { json, runDriven, world } from "../../support/effect.ts";

const RAW = JSON.parse(readFileSync(new URL("../../fixtures/rws/catalog.json", import.meta.url), "utf8")) as unknown;
const ix = buildIndex(RAW);
const WATHTE = { grootheid: "WATHTE", compartiment: "OW" };

function thrown(f: () => unknown): ToolInputError {
  try {
    f();
  } catch (e) {
    if (e instanceof ToolInputError) return e;
    throw e;
  }
  throw new Error("expected a ToolInputError");
}

describe("buildIndex", () => {
  test("joins the metadata to its locations", () => {
    expect(ix.byCode.get("lobith.bovenrijn.tolkamer")?.grootheden).toEqual(["OW:WATHTE", "OW:Q"]);
    expect(ix.byCode.get("vlissingen")?.grootheden).toEqual(["OW:T", "LT:T"]);
    expect(ix.all).toHaveLength(8);
  });
});

describe("resolveLocation", () => {
  test("an exact code wins over name tokens", () => {
    expect(resolveLocation(ix, "hoekvanholland").code).toBe("hoekvanholland");
  });
  test("a code that is another location's exact name: the code wins, not ambiguous", () => {
    const raw = RAW as { LocatieLijst: unknown[] };
    const ix2 = buildIndex({ ...raw, LocatieLijst: [...raw.LocatieLijst, { Locatie_MessageID: 999, Code: "schelde.vlissingen.boei", Naam: "vlissingen", Lat: 51.4, Lon: 3.5 }] });
    expect(resolveLocation(ix2, "vlissingen").code).toBe("vlissingen");
    expect(resolveLocation(ix2, "Vlissingen").code).toBe("vlissingen");
  });
  test("a code that doesn't measure the grootheid: the hint is about that location, not 'by that name'", () => {
    const e = thrown(() => resolveLocation(ix, "vlissingen", WATHTE));
    expect(e.hint).toContain("vlissingen measures OW:T, LT:T");
  });
  test("narrowed by grootheid: Lobith + WATHTE is one location; without it, ambiguous with both codes", () => {
    expect(resolveLocation(ix, "Lobith", WATHTE).code).toBe("lobith.bovenrijn.tolkamer");
    const e = thrown(() => resolveLocation(ix, "Lobith"));
    expect(e.hint).toContain("lobith.bovenrijn.tolkamer");
    expect(e.hint).toContain("lobith.bovenrijn.haven");
  });
  test("case, spaces and accents are normalised", () => {
    expect(resolveLocation(ix, "hoek van holland", WATHTE).code).toBe("hoekvanholland");
    expect(resolveLocation(ix, "HOEK VAN HÔLLAND", WATHTE).code).toBe("hoekvanholland");
  });
  test("two locations with one name: ambiguous, candidates as code (naam)", () => {
    const e = thrown(() => resolveLocation(ix, "Haringvliet", WATHTE));
    expect(e.hint).toContain("haringvliet.sluis (Haringvliet)");
    expect(e.hint).toContain("haringvliet.10 (Haringvliet)");
  });
  test("unknown: the hint names rws_locations", () => {
    expect(thrown(() => resolveLocation(ix, "Atlantis")).hint).toContain("rws_locations");
  });
  test("a name that exists but not for the wanted grootheid says so", () => {
    const e = thrown(() => resolveLocation(ix, "Vlissingen", WATHTE));
    expect(e.message).toContain("WATHTE");
  });
});

describe("searchLocations", () => {
  test("by name, optionally narrowed to a grootheid", () => {
    expect(searchLocations(ix, "lobith").map((l) => l.code)).toEqual(["lobith.bovenrijn.haven", "lobith.bovenrijn.tolkamer"]);
    expect(searchLocations(ix, "lobith", "WATHTE").map((l) => l.code)).toEqual(["lobith.bovenrijn.tolkamer"]);
  });
  test("limit", () => {
    expect(searchLocations(ix, "haringvliet", undefined, 1)).toHaveLength(1);
  });
});

describe("catalog (DD-API)", () => {
  test("POSTs OphalenCatalogus once with Grootheden + Compartimenten; a second call comes from memory", async () => {
    const r = await runDriven(
      Effect.gen(function* () {
        const a = yield* catalog();
        const b = yield* catalog();
        return { n: a.all.length, same: a === b, calls: world().calls };
      }),
      { route: (u) => (u.pathname.endsWith("/METADATASERVICES/OphalenCatalogus") ? json(RAW) : undefined) },
    );
    expect(r.n).toBe(8);
    expect(r.same).toBe(true);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.method).toBe("POST");
    expect(r.calls[0]?.body).toContain('"Grootheden":true');
    expect(r.calls[0]?.body).toContain('"Compartimenten":true');
  });
  test("the stored catalog is the location list, not the raw 1.6 MB LocatieLijst", async () => {
    const r = await runDriven(
      Effect.gen(function* () {
        yield* catalog();
        const row = yield* (yield* CacheStore).get("rws", "catalog:v2");
        return { body: row?.read(), old: yield* (yield* CacheStore).get("rws", "catalog:v1") };
      }),
      { route: (u) => (u.pathname.endsWith("/METADATASERVICES/OphalenCatalogus") ? json(RAW) : undefined) },
    );
    expect(r.old).toBeUndefined();
    expect(r.body).not.toContain("LocatieLijst");
    const stored = JSON.parse(r.body ?? "null") as { code: string; grootheden: string[] }[];
    expect(stored).toHaveLength(8);
    expect(stored.find((l) => l.code === "vlissingen")?.grootheden).toEqual(["OW:T", "LT:T"]);
  });
  test("a stored index serves a fresh process without a request, equal to the built one", async () => {
    const stored = JSON.stringify(ix.all);
    const r = await runDriven(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* (yield* CacheStore).put("rws", { key: "catalog:v2", body: stored, fetchedAt: now, freshUntil: now + 600_000, staleUntil: now + 700_000 });
        const c = yield* catalog();
        return { code: resolveLocation(c, "Lobith", WATHTE).code, n: c.all.length, calls: world().calls.length, names: c.byName.size };
      }),
    );
    expect(r).toEqual({ code: "lobith.bovenrijn.tolkamer", n: 8, calls: 0, names: ix.byName.size });
  });
});
