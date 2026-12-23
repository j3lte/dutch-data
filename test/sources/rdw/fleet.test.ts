import { describe, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { source } from "../../../src/sources/rdw/index.ts";
import { drive, json, runDriven, runDrivenExit, runTest, world, type Route } from "../../support/effect.ts";
import { callE, fixture, tool, type Obj } from "./support.ts";

const YEARS = fixture("fleet-tesla-jaar.json");
const HYBRIDS = fixture("fleet-brandstof-hybride.json");

function route(rows: readonly Obj[]): Route {
  return () => json(rows);
}

function call(input: Obj, rows: readonly Obj[] = YEARS): Promise<Obj> {
  return runDriven(callE("rdw_fleet_count", input), { route: route(rows) });
}

describe("rdw_fleet_count", () => {
  test("Tesla per year: chronological, numbers, a missing year is null, totals, citation, request", async () => {
    const r = await call({ groupBy: ["jaarEersteToelating"], voertuigsoort: "Personenauto", merk: "tesla" });
    expect(r.groepen).toEqual([
      { jaarEersteToelating: 2019, aantal: 24979 },
      { jaarEersteToelating: 2023, aantal: 20857 },
      { jaarEersteToelating: 2024, aantal: 30506 },
      { jaarEersteToelating: null, aantal: 748 },
    ]);
    expect(r.totaal).toBe(77090);
    expect(r.filters).toEqual({ voertuigsoort: "Personenauto", merk: "TESLA" });
    expect(r.bron).toEqual(["https://opendata.rdw.nl/d/m9d7-ebf2"]);
    expect(String(r.request)).toStartWith("https://opendata.rdw.nl/resource/m9d7-ebf2.json?");
    const q = new URL(world().calls[0]?.url ?? "").searchParams;
    expect(q.get("$where")).toBe("voertuigsoort = 'Personenauto' AND merk = 'TESLA'");
    expect(q.get("$group")).toBe("jaar");
    expect(q.get("$limit")).toBe("201");
  });

  test("a hybrid class: the missing key is 'geen'; fuel rows note says one count per fuel", async () => {
    const r = await call({ dataset: "brandstof", brandstof: "Elektriciteit", groupBy: ["hybride"] }, HYBRIDS);
    expect(r.groepen).toEqual([
      { hybride: "geen", aantal: 1296042 },
      { hybride: "NOVC-HEV", aantal: 1012823 },
      { hybride: "OVC-HEV", aantal: 743172 },
    ]);
    expect(String(r.noot)).toContain("once per fuel");
    expect(String(r.noot)).toContain("hybride geen");
  });

  test("a hybrid class without a fuel: Elektriciteit is added, in the filters and the note", async () => {
    const r = await call({ dataset: "brandstof", groupBy: ["hybride"] }, HYBRIDS);
    expect(r.filters).toEqual({ brandstof: "Elektriciteit" });
    expect(String(r.noot)).toContain("Elektriciteit was added");
    expect(String(r.noot)).not.toContain("fuel registrations");
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("$where")).toBe("brandstof_omschrijving = 'Elektriciteit'");
  });

  test("the electric proxy says it is a proxy", async () => {
    const r = await call({ groupBy: ["merk"], voertuigsoort: "Personenauto", zonderVerbrandingsmotor: true }, [{ merk: "TESLA", aantal: "138844" }]);
    expect(String(r.noot)).toContain("proxy");
    expect(r.groepen).toEqual([{ merk: "TESLA", aantal: 138844 }]);
  });

  test.each<[string, Obj, string]>([
    ["merk", { merk: "TESLO" }, "drop the merk filter and groupBy merk to see the stored spelling"],
    ["merk and model", { merk: "TESLA", handelsbenaming: "MODL" }, "drop the merk or handelsbenaming filter and groupBy merk or handelsbenaming to see the stored spelling (for handelsbenaming keep merk and group by handelsbenaming)"],
    ["colour", { kleur: "ZWART" }, "drop the kleur filter and groupBy kleur to see the stored spelling"],
    ["body style", { inrichting: "hatchbak" }, "drop the inrichting filter and groupBy inrichting to see the stored spelling"],
  ])("zero with a text filter points at the stored spelling: %s", async (_n, input, hint) => {
    const r = await call({ groupBy: ["merk"], ...input }, []);
    expect(r.totaal).toBe(0);
    expect(String(r.noot)).toContain(`0: ${hint}`);
  });

  test("zero without a text filter, or a non-zero total, has no spelling note", async () => {
    expect((await call({ groupBy: ["merk"], voertuigsoort: "Personenauto" }, [])).noot).toBeUndefined();
    expect((await call({ groupBy: ["merk"], merk: "TESLA" }, [{ merk: "TESLA", aantal: "3" }])).noot).toBeUndefined();
  });

  test("more groups than top: cut at top, no total, afgekapt", async () => {
    const rows = [{ merk: "A", aantal: "3" }, { merk: "B", aantal: "2" }, { merk: "C", aantal: "1" }];
    const r = await call({ groupBy: ["merk"], top: 2 }, rows);
    expect(r.groepen).toEqual([{ merk: "A", aantal: 3 }, { merk: "B", aantal: 2 }]);
    expect(r.totaal).toBeNull();
    expect(r.afgekapt).toBe(true);
  });

  test("no groupBy: one total, no groups; the query still groups (fast) on a coarse field", async () => {
    const r = await call({ merk: "TESLA" }, [{ voertuigsoort: "Personenauto", aantal: "10" }, { voertuigsoort: "Bedrijfsauto", aantal: "5" }]);
    expect(r.totaal).toBe(15);
    expect("groepen" in r).toBe(false);
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("$group")).toBe("voertuigsoort");
  });

  test("an empty answer is a zero total, not an error", async () => {
    const r = await call({ groupBy: ["merk"], merk: "NOPE" }, []);
    expect(r).toMatchObject({ totaal: 0, groepen: [] });
  });

  test("privacy: no kenteken key in any result, nor in the request", async () => {
    const results = [
      await call({ groupBy: ["merk"], merk: "TESLA" }, [{ merk: "TESLA", aantal: "1", kenteken: "AB12CD" }]),
      await call({}, [{ voertuigsoort: "Personenauto", aantal: "1", kenteken: "AB12CD" }]),
      await call({ dataset: "brandstof", groupBy: ["brandstof"] }, [{ brandstof_omschrijving: "Benzine", aantal: "2", kenteken: "ZZ99ZZ" }]),
    ];
    for (const r of results) {
      expect(JSON.stringify(r).toLowerCase()).not.toContain("kenteken");
      expect(JSON.stringify(r)).not.toMatch(/AB12CD|ZZ99ZZ/);
    }
  });

  test("groupBy kenteken is refused before any request", async () => {
    const exit = await runDrivenExit(callE("rdw_fleet_count", { groupBy: ["kenteken"] }), { route: route(YEARS) });
    expect(exit._tag).toBe("Failure");
    const err = exit._tag === "Failure" ? (exit.cause.reasons[0] as { error?: unknown }).error : undefined;
    expect(err).toBeInstanceOf(ToolInputError);
    expect(world().calls).toHaveLength(0);
  });

  test("a fuel × make mix is refused before any request", async () => {
    const exit = await runDrivenExit(callE("rdw_fleet_count", { merk: "TESLA", brandstof: "Elektriciteit" }), { route: route(YEARS) });
    const err = exit._tag === "Failure" ? (exit.cause.reasons[0] as { error?: unknown }).error : undefined;
    expect((err as ToolInputError).hint).toContain("zonderVerbrandingsmotor");
    expect(world().calls).toHaveLength(0);
  });

  test("the schema refuses a third group, a bad fuel and top out of range", async () => {
    for (const input of [{ groupBy: ["a", "b", "c"] }, { dataset: "brandstof", brandstof: "Kernenergie" }, { top: 0 }, { top: 201 }, { dataset: "gebreken" }]) {
      const exit = await runDrivenExit(callE("rdw_fleet_count", input), { route: route(YEARS) });
      expect([JSON.stringify(input), exit._tag]).toEqual([JSON.stringify(input), "Failure"]);
    }
  });

  test("the same question twice is one request (cached a day)", async () => {
    await call({ groupBy: ["merk"] }, [{ merk: "A", aantal: "1" }]);
    await call({ groupBy: ["merk"] }, [{ merk: "A", aantal: "1" }]);
    expect(world().calls).toHaveLength(1);
  });

  test("an answer that is not a list is refused, not cached", async () => {
    const exit = await runDrivenExit(callE("rdw_fleet_count", { groupBy: ["merk"] }), { route: () => json({ error: true, message: "boom" }) });
    expect(exit._tag).toBe("Failure");
  });
});

describe("rdw_fleet_count deadlines", () => {
  test("deadline 180 s, per attempt 90 s, one retry", async () => {
    expect(tool("rdw_fleet_count").deadlineSeconds).toBe(180);
    for (const t of source.tools.filter((x) => x.name !== "rdw_fleet_count")) expect(t.deadlineSeconds).toBeUndefined();
    const hang = () => new Promise<Response>(() => undefined);
    const started = Effect.gen(function* () {
      const t0 = yield* Clock.currentTimeMillis;
      const exit = yield* Effect.exit(callE("rdw_fleet_count", { groupBy: ["merk"] }));
      return { exit, ms: (yield* Clock.currentTimeMillis) - t0, calls: world().calls.length };
    });
    // 500 ms steps: at the default 100 ms the 180 s take 2.5 s of real time, and on a busy machine more than drive's 4 s
    const { exit, ms, calls } = await runTest(drive(started, 500), { clock: "test", route: hang as never });
    expect(exit._tag).toBe("Failure");
    expect(calls).toBe(2);
    expect(ms).toBeGreaterThanOrEqual(180_000);
    expect(ms).toBeLessThan(181_000);
  });
});

describe("rdw_fleet_count and top", () => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ merk: `M${i}`, aantal: String(1000 - i) }));

  test("another top is cut from the same cached count: one request, its own truncation", async () => {
    const answers = await runDriven(
      Effect.forEach([2, 40, 200], (top) => callE("rdw_fleet_count", { groupBy: ["merk"], top })),
      { route: route(rows) },
    );
    expect(world().calls).toHaveLength(1);
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("$limit")).toBe("201");
    expect(answers.map((r) => [(r.groepen as unknown[]).length, r.totaal, r.afgekapt])).toEqual([[2, null, true], [40, null, true], [200, null, true]]);
  });

  test("top at or above the number of groups: complete, with a total", async () => {
    const r = await call({ groupBy: ["merk"], top: 3 }, rows.slice(0, 3));
    expect([r.totaal, r.afgekapt]).toEqual([2997, undefined]);
  });
});

describe("the model filter is a prefix: the result says so", () => {
  test("with handelsbenaming a short note names how it matches", async () => {
    const r = await call({ merk: "VOLKSWAGEN", handelsbenaming: "golf" }, [{ voertuigsoort: "Personenauto", aantal: "3" }]);
    expect(String(r.noot)).toBe("handelsbenaming matches names that start with 'GOLF': 'GOLF PLUS' counts, 'VOLKSWAGEN GOLF' does not (groupBy handelsbenaming shows the spellings).");
  });

  test("without a merk the example names no make", async () => {
    const r = await call({ handelsbenaming: "model 3" }, [{ voertuigsoort: "Personenauto", aantal: "3" }]);
    expect(String(r.noot)).toContain("'MODEL 3 PLUS' counts, a name with the make in front does not");
  });
});
