/** Shared PDOK Locatieserver client (src/sources/shared/pdok.ts): area lookup, caller attribution, cache. Offline. */
import { describe, expect, test } from "bun:test";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { Effect } from "effect";
import { locate, locateArea } from "../../../src/sources/shared/pdok.ts";
import { json, runTest, runTestExit, world } from "../../support/effect.ts";

const CALLER = { source: "overheid", breakerKey: "overheid-pdok" };
const SQUARE = "MULTIPOLYGON(((5.0 52.0,5.2 52.0,5.2 52.2,5.0 52.2,5.0 52.0)))";

function docs(...d: Record<string, string>[]): Response {
  return json({ response: { numFound: d.length, docs: d } });
}

/** A failed exit as text (tag and message), or undefined when it succeeded. */
function failure(exit: { _tag: string }): string | undefined {
  return exit._tag === "Failure" ? JSON.stringify(exit) : undefined;
}

describe("locateArea", () => {
  test("a gemeente: name, type, polygon and envelope, one request with the area types", async () => {
    const [a, stored] = await runTest(
      Effect.gen(function* () {
        const a = yield* locateArea(CALLER, "Utrecht");
        const row = yield* (yield* CacheStore).get("overheid", `pdok-area:${world().calls[0]?.url}`);
        return [a, row] as const;
      }),
      { route: () => docs({ type: "gemeente", weergavenaam: "Gemeente Utrecht", geometrie_ll: SQUARE }) },
    );
    expect(a.naam).toBe("Gemeente Utrecht");
    expect(a.type).toBe("gemeente");
    expect(a.geometry.type).toBe("MultiPolygon");
    expect(a.bbox).toEqual([5.0, 52.0, 5.2, 52.2]);
    const calls = world().calls;
    expect(calls.length).toBe(1);
    const u = new URL(calls[0]?.url ?? "");
    expect(u.searchParams.get("q")).toBe("Utrecht");
    expect(u.searchParams.get("fq")).toBe("type:(provincie OR gemeente OR woonplaats OR wijk OR buurt)");
    expect(u.searchParams.get("fl")).toBe("type,weergavenaam,geometrie_ll");
    expect(stored).toBeDefined();
  });

  test("'provincie Utrecht' narrows to that type and drops the word from q", async () => {
    await runTest(locateArea(CALLER, "provincie Utrecht"), { route: () => docs({ type: "provincie", weergavenaam: "Provincie Utrecht", geometrie_ll: SQUARE }) });
    const u = new URL(world().calls[0]?.url ?? "");
    expect(u.searchParams.get("fq")).toBe("type:provincie");
    expect(u.searchParams.get("q")).toBe("Utrecht");
  });

  test("ranking: every word must be in the name, an exact name wins, gemeente before provincie (live order kept)", async () => {
    // the Locatieserver's own order for these queries: provincie first
    const route = () =>
      docs(
        { type: "provincie", weergavenaam: "Provincie Utrecht", geometrie_ll: SQUARE },
        { type: "buurt", weergavenaam: "Lombok-Oost Utrecht", geometrie_ll: SQUARE },
        { type: "gemeente", weergavenaam: "Gemeente Utrecht", geometrie_ll: SQUARE },
        { type: "woonplaats", weergavenaam: "Utrecht, Utrecht, Utrecht", geometrie_ll: SQUARE },
      );
    expect((await runTest(locateArea(CALLER, "Lombok Utrecht"), { route })).naam).toBe("Lombok-Oost Utrecht");
    expect((await runTest(locateArea(CALLER, "Utrecht"), { route })).naam).toBe("Gemeente Utrecht");
    expect(new URL(world().calls[0]!.url).searchParams.get("rows")).toBe("10");
  });

  test("the top-ranked doc has no polygon: the next candidate is used", async () => {
    const route = () =>
      docs(
        { type: "gemeente", weergavenaam: "Gemeente Utrecht", geometrie_ll: "POINT(5.1 52.1)" },
        { type: "woonplaats", weergavenaam: "Utrecht, Utrecht, Utrecht", geometrie_ll: SQUARE },
      );
    const a = await runTest(locateArea(CALLER, "Utrecht"), { route });
    expect(a.naam).toBe("Utrecht, Utrecht, Utrecht");
    expect(world().calls).toHaveLength(1);
  });

  test("only a point matches: input error saying it is not an area", async () => {
    const exit = await runTestExit(locateArea(CALLER, "3512KT"), {
      route: (u) => (u.searchParams.get("fq")?.startsWith("type:(") ? docs() : docs({ type: "postcode", weergavenaam: "3512KT Utrecht", geometrie_ll: "POINT(5.1 52.1)" })),
    });
    const f = failure(exit);
    expect(f).toContain("not an area");
    expect(f).toContain("ToolInputError");
  });

  test("nothing found: input error", async () => {
    const exit = await runTestExit(locateArea(CALLER, "Xyzzy"), { route: () => docs() });
    expect(failure(exit)).toContain("area not found: Xyzzy");
  });

  test("a second lookup comes from the cache", async () => {
    const route = () => docs({ type: "buurt", weergavenaam: "Lombok Utrecht", geometrie_ll: SQUARE });
    await runTest(twoLookups(), { route });
    expect(world().calls.length).toBe(1);
  });

  test("empty name: input error", async () => {
    const exit = await runTestExit(locateArea(CALLER, "  "), { route: () => docs() });
    expect(failure(exit)).toContain("ToolInputError");
    expect(world().calls.length).toBe(0);
  });
});

describe("locate (moved from politie)", () => {
  test("an address gives a point and CBS codes, attributed to the caller", async () => {
    const [l, stored] = await runTest(
      Effect.gen(function* () {
        const l = yield* locate({ source: "politie", breakerKey: "politie-pdok" }, "Dam 1, Amsterdam");
        const row = yield* (yield* CacheStore).get("politie", `pdok:${world().calls[0]?.url}`);
        return [l, row] as const;
      }),
      {
      route: () => docs({ type: "adres", weergavenaam: "Dam 1, 1012JS Amsterdam", centroide_ll: "POINT(4.8926 52.3731)", gemeentecode: "0363", wijkcode: "WK036300", buurtcode: "BU03630000" }),
    },
    );
    expect(l).toEqual({ naam: "Dam 1, 1012JS Amsterdam", type: "adres", lat: 52.3731, lon: 4.8926, gemeente: "GM0363", wijk: "WK036300", buurt: "BU03630000" });
    expect(stored).toBeDefined();
  });
});

function twoLookups() {
  return Effect.all([locateArea(CALLER, "Lombok Utrecht"), locateArea(CALLER, "Lombok Utrecht")], { concurrency: 1 });
}
