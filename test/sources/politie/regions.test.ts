/**
 * resolveGeos: codes and names in one list, title lookups per table in batches, code pools read once per call.
 * Calls resolveGeos directly against the politie fake; WijkenEnBuurten is swapped for a synthetic one that knows
 * every BU0001xxxx code (and no BU9999xxxx).
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Cache } from "../../../src/core/cache/cache.ts";
import { resolveGeos } from "../../../src/sources/politie/regions.ts";
import { fakePolitie } from "../../fixtures/politie/fake.ts";
import { drive, json, type FetchCall } from "../../support/effect.ts";
import { h, useRoute, useSession } from "./harness.ts";

useSession();

function resolve(spec: string, level?: "gemeente") {
  return h.session.run(drive(resolveGeos(spec, "misdrijven", level)));
}

function titleCalls(): FetchCall[] {
  return h.calls.filter((c) => c.url.includes("/WijkenEnBuurten") && decodeURIComponent(c.url).includes("Key eq"));
}

/** The fake, but WijkenEnBuurten key lookups answer for synthetic codes too. */
function syntheticRoute(): void {
  const base = fakePolitie();
  useRoute((u) => {
    const f = u.searchParams.get("$filter") ?? "";
    if (u.hostname === "dataderden.cbs.nl" && u.pathname.endsWith("/WijkenEnBuurten") && f.includes("Key eq")) {
      const keys = [...f.matchAll(/Key eq '([^']*)'/g)].map((m) => (m[1] as string).trim()).filter((k) => !k.startsWith("BU9999"));
      return json({ value: keys.map((k) => ({ Key: k.padEnd(10), Title: `Buurt ${k}`, Municipality: "GM0363" })) });
    }
    return base(u);
  });
}

describe("resolveGeos characterisation", () => {
  test("a mix of codes and names keeps input order", async () => {
    const gs = await resolve("GM0363, Utrecht, BU0363AB01");
    expect(gs).toEqual([
      { code: "GM0363", naam: "Amsterdam", kind: "GM" },
      { code: "GM0344", naam: "Utrecht (gemeente)", kind: "GM" },
      { code: "BU0363AB01", naam: "Jordaan-Noord", kind: "BU" },
    ]);
  });

  test("a code missing from its table keeps the code as its name; known codes keep their titles", async () => {
    const gs = await resolve("BU0363AB01,BU0363ZZ99,GM0363,GM9999");
    expect(gs.map((g) => [g.code, g.naam])).toEqual([
      ["BU0363AB01", "Jordaan-Noord"],
      ["BU0363ZZ99", "BU0363ZZ99"],
      ["GM0363", "Amsterdam"],
      ["GM9999", "GM9999"],
    ]);
  });

  test("bracketed names resolve as whole titles", async () => {
    const gs = await resolve("Bergen (L.), Bergen (NH.), Utrecht (PV)");
    expect(gs.map((g) => g.code)).toEqual(["GM0893", "GM0373", "PV26"]);
  });
});

describe("resolveGeos batching", () => {
  test("50 buurt codes make 2 title requests", async () => {
    syntheticRoute();
    const codes = Array.from({ length: 50 }, (_, i) => `BU0001${String(i).padStart(4, "0")}`);
    const gs = await resolve(codes.join(","));
    expect(gs.map((g) => g.code)).toEqual(codes);
    expect(gs.map((g) => g.naam)).toEqual(codes.map((c) => `Buurt ${c}`));
    expect(titleCalls().length).toBe(2);
  });

  test("the same codes in another order are the same batches: no new title request", async () => {
    syntheticRoute();
    const codes = Array.from({ length: 50 }, (_, i) => `BU0001${String(i).padStart(4, "0")}`);
    await resolve(codes.join(","));
    const n = h.calls.length;
    const gs = await resolve([...codes].reverse().join(","));
    expect(gs.map((g) => g.code)).toEqual([...codes].reverse());
    expect(h.calls.slice(n).filter((c) => titleCalls().includes(c))).toEqual([]);
  });

  test("a missing code among 49 known ones keeps its code as name, order kept", async () => {
    syntheticRoute();
    const codes = Array.from({ length: 49 }, (_, i) => `BU0001${String(i).padStart(4, "0")}`);
    codes.splice(20, 0, "BU99990000");
    const gs = await resolve(codes.join(","));
    expect(gs.map((g) => g.code)).toEqual(codes);
    expect(gs[20]).toEqual({ code: "BU99990000", naam: "BU99990000", kind: "BU" });
    expect(gs[21]?.naam).toBe("Buurt BU00010020");
  });

  test("codes of different tables, names mixed in: one title request per table", async () => {
    syntheticRoute();
    const gs = await resolve("BU00010001,GM0363,WK0363AB,Utrecht,BU00010002");
    expect(gs.map((g) => g.code)).toEqual(["BU00010001", "GM0363", "WK0363AB", "GM0344", "BU00010002"]);
    expect(titleCalls().length).toBe(1);
  });
});

/** Every cache read of the run, by key. */
function countingReads(effect: ReturnType<typeof resolveGeos>): Promise<Map<string, number>> {
  const reads = new Map<string, number>();
  const counted = Effect.flatMap(Cache, (real) =>
    Effect.provideService(effect, Cache, {
      cached: (route, fetch) => {
        const k = route.key.replace(/@.*$/, ""); // the Modified stamp is not part of what is counted
        reads.set(k, (reads.get(k) ?? 0) + 1);
        return real.cached(route, fetch);
      },
      peek: real.peek,
    }),
  );
  return h.session.run(drive(Effect.map(counted, () => reads)));
}

describe("resolveGeos pools", () => {
  test("names load each code pool once per call", async () => {
    const reads = await countingReads(resolveGeos("Utrecht, Amsterdam, Zwolle", "misdrijven"));
    expect(reads.get("dim:47013NED:RegioS")).toBe(1);
    expect(reads.get("dim:47015NED:Plaatsen")).toBe(1);
  });

  test("bracketed names with a whole title read the region pool once", async () => {
    const reads = await countingReads(resolveGeos("Bergen (L.), Bergen (NH.), Utrecht (PV)", "misdrijven"));
    expect(reads.get("dim:47013NED:RegioS")).toBe(1);
  });
});
