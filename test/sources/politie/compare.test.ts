/** Comparisons over equal months, incomplete areas in rankings, overlapping period groups (review 2026-12-22). */
import { describe, expect, test } from "bun:test";
import { fakePolitie } from "../../fixtures/politie/fake.ts";
import { json } from "../../support/effect.ts";
import { call, inputError, useRoute, useSession } from "./harness.ts";

type Row = Record<string, unknown>;
type Ranking = { periode: { nu: string[]; vorig: string[] }; ranking: Row[]; onvolledig?: string[]; let?: string };
useSession();

/** Null the measures of the matching data rows. */
function nulled(match: (x: Row) => boolean): void {
  const f = fakePolitie();
  useRoute(async (u: URL) => {
    const r = f(u);
    if (!r || !u.pathname.includes("47013NED/TypedDataSet")) return r;
    const b = (await r.json()) as { value: Row[] };
    for (const x of b.value) if (match(x)) for (const k of Object.keys(x)) if (typeof x[k] === "number" && k !== "ID") x[k] = null;
    return json(b);
  });
}

function amsterdam(o: Ranking): Row | undefined {
  return o.ranking.find((r) => r.code === "GM0363");
}

describe("ranking over unequal periods", () => {
  test("an incomplete year against a whole year compares the same months", async () => {
    const o = await call<Ranking>("politie_ranking", { level: "gemeente", period: "2026", compareTo: "2025" });
    expect(o.periode).toEqual({ nu: ["2026 (t/m maart)"], vorig: ["2025 (t/m maart)"] });
    // 80 × 10 × year factor × 3 months
    expect(amsterdam(o)).toMatchObject({ nu: 7200, vorig: 4800, verschilPct: 50 });
  });

  test("the other way round narrows period itself", async () => {
    const o = await call<Ranking>("politie_ranking", { level: "gemeente", period: "2025", compareTo: "2026" });
    expect(o.periode).toEqual({ nu: ["2025 (t/m maart)"], vorig: ["2026 (t/m maart)"] });
    expect(amsterdam(o)).toMatchObject({ nu: 4800, vorig: 7200 });
  });

  test("months against a whole year take the same months of that year", async () => {
    const o = await call<Ranking>("politie_ranking", { level: "gemeente", period: "2026-02..2026-03", compareTo: "2025" });
    expect(o.periode.vorig).toEqual(["2025-02..2025-03"]);
    expect(amsterdam(o)).toMatchObject({ nu: 4800, vorig: 3200 });
  });

  test("equal numbers of months stay as asked", async () => {
    const o = await call<Ranking>("politie_ranking", { level: "gemeente", period: "2026-03", compareTo: "2026-02" });
    expect(o.periode).toEqual({ nu: ["2026-03"], vorig: ["2026-02"] });
  });

  test("no equal set: refused with a usable period", async () => {
    const e = await inputError("politie_ranking", { level: "gemeente", period: "2025-10..2026-03", compareTo: "2024" });
    expect(e.hint).toContain("2025-10..2026-03");
    const two = await inputError("politie_ranking", { level: "gemeente", period: "2026", compareTo: "2024,2025" });
    expect(two.hint).toContain("same number of months");
  });

  test("the narrowed year must not be the other side itself", async () => {
    await inputError("politie_ranking", { level: "gemeente", period: "2025-03", compareTo: "2025" });
  });

  test("overlapping periods would count a month twice: refused", async () => {
    const e = await inputError("politie_ranking", { level: "gemeente", period: "2025,2025-03" });
    expect(e.message).toContain("overlap");
  });

  test("politie_geojson compares the same months too", async () => {
    const o = await call<{ metadata: Row; features: { properties: Row }[] }>("politie_geojson", { level: "gemeente", period: "2026", compareTo: "2025" });
    expect(o.metadata.periode).toEqual(["2025 (t/m maart)", "2026 (t/m maart)"]);
  });
});

describe("overlapping period groups", () => {
  test("a month asked next to its year stays in the year", async () => {
    const o = await call<{ rijen: Row[] }>("politie_crimes", { regions: "Amsterdam", period: "2026,2026-03" });
    expect(o.rijen.map((r) => [r.periode, r.geregistreerde_misdrijven])).toEqual([
      ["2026 (t/m maart)", 7200],
      ["2026-03", 2400],
    ]);
  });
});

describe("areas with unknown months", () => {
  test("not ranked, and listed", async () => {
    nulled((x) => String(x.RegioS).startsWith("GM0363") && x.Perioden !== "2026MM03");
    const o = await call<Ranking>("politie_ranking", { level: "gemeente", period: "laatste:3" });
    expect(amsterdam(o)).toBeUndefined();
    expect(o.onvolledig).toEqual(["Amsterdam (GM0363)"]);
    expect(o.let).toContain("niet gerangschikt");
  });

  test("one period: a gap on the earlier side keeps the area out too", async () => {
    nulled((x) => String(x.RegioS).startsWith("GM0363") && x.Perioden === "2025MM02");
    const o = await call<Ranking>("politie_ranking", { level: "gemeente", period: "2026", compareTo: "2025" });
    expect(amsterdam(o)).toBeUndefined();
    expect(o.onvolledig).toEqual(["Amsterdam (GM0363)"]);
  });

  test("a map keeps the area, without a value", async () => {
    nulled((x) => String(x.RegioS).startsWith("GM0363") && x.Perioden === "2026MM02");
    const o = await call<{ metadata: Row; features: { properties: Row }[] }>("politie_geojson", { level: "gemeente", within: "Noord-Holland", period: "laatste:3" });
    expect(o.features.find((f) => f.properties.code === "GM0363")?.properties.waarde).toBeNull();
    expect(o.metadata.onvolledig).toEqual(["Amsterdam (GM0363)"]);
  });

});
