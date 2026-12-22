/**
 * Police figures are in today's borders, 03759ned's inwoners in each year's own: before a herindeling the inwoners
 * of the gemeenten of then are summed (review 2026-12-22).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { fakeCbs, type FakeTable } from "../../fixtures/cbs/fake.ts";
import { fakePolitie } from "../../fixtures/politie/fake.ts";
import { call, h, useRoute, useSession } from "./harness.ts";

type Year = { jaar: string; inwoners: number | null };
type Trend = { bevolking: string[]; reeksen: { code: string; jaren: Year[] }[] };
useSession();

function from(...codes: string[]): string {
  return codes.map((c) => `- Oud (${c}),\r\n... 1 hectare\r\n`).join("");
}

const DESCRIPTIONS: Record<string, string> = {
  // took in GM9001 on 1 January 2025
  GM0344: `Gemeentelijke herindeling per 01-01-2025, ontvangen van:\r\n${from("GM9001", "GM0344")}`,
  // formed on 1 January 2025 out of two others
  GM0362: `Ontstaan per 01-01-2025, ontvangen van:\r\n${from("GM9002", "GM9003")}`,
  // GM9004 was split over these two
  GM0307: `Gemeentelijke herindeling per 01-01-2025, ontvangen van:\r\n${from("GM9004")}`,
  GM0363: `Gemeentelijke herindeling per 01-01-2025, ontvangen van:\r\n${from("GM9004")}`,
};

for (const [code, datum] of [["GM9001", "01-01-2025"], ["GM9002", "01-01-2025"], ["GM9003", "01-01-2025"], ["GM9004", "01-01-2025"]]) DESCRIPTIONS[code as string] = `Opgeheven per ${datum}, overgegaan naar:\r\n`;

/** Inwoners per year; a gemeente has no row for the years it did not exist. */
const POP: Record<string, Partial<Record<string, number>>> = {
  GM0344: { "2024": 100_000, "2025": 130_000 },
  GM9001: { "2024": 25_000 },
  GM0362: { "2025": 90_000 },
  GM9002: { "2024": 50_000 },
  GM9003: { "2024": 38_000 },
  GM0307: { "2024": 60_000, "2025": 62_000 },
  GM0363: { "2024": 800_000, "2025": 815_000 },
  GM9004: { "2024": 14_000 },
  GM0373: { "2024": 29_000, "2025": 30_000 },
  // 03759ned's own provincie rows are in that year's borders: never used for police rates
  PV26: { "2024": 999_000, "2025": 999_000 },
};

const BEVOLKING: FakeTable = {
  id: "03759ned",
  title: "Bevolking op 1 januari",
  backend: "v4",
  dims: [
    { id: "RegioS", kind: "GeoDimension", codes: Object.keys(POP).map((id) => ({ id, title: id, description: DESCRIPTIONS[id] ?? "" })) },
    { id: "Perioden", kind: "TimeDimension", codes: [{ id: "2023JJ00", title: "2023" }, { id: "2024JJ00", title: "2024" }, { id: "2025JJ00", title: "2025" }] },
  ],
  measures: [{ id: "M000352", title: "Bevolking op 1 januari" }],
  value: (o) => POP[o.RegioS as string]?.[(o.Perioden as string).slice(0, 4)] ?? null,
};

beforeEach(() => {
  const politie = fakePolitie();
  const bevolking = fakeCbs([BEVOLKING]);
  useRoute((u) => (u.hostname === "datasets.cbs.nl" && u.pathname.includes("/03759ned/") ? bevolking(u) : politie(u)));
});

async function inwoners(regions: string): Promise<{ years: (number | null)[]; bevolking: string }> {
  const o = await call<Trend>("politie_trend", { regions, from: "2024", to: "2025", perInhabitant: true });
  return { years: o.reeksen[0]?.jaren.map((j) => j.inwoners) ?? [], bevolking: o.bevolking.join(" | ") };
}

describe("police rates across a herindeling", () => {
  test("before a merger the gemeenten of then are summed", async () => {
    const o = await inwoners("GM0344");
    expect(o.years).toEqual([125_000, 130_000]);
    expect(o.bevolking).toContain("GM0344 2024 = GM0344 + GM9001");
  });

  test("a gemeente formed later: its predecessors, not its own first year", async () => {
    const o = await inwoners("GM0362");
    expect(o.years).toEqual([88_000, 90_000]);
    expect(o.bevolking).toContain("GM0362 2024 = GM9002 + GM9003");
  });

  test("a split predecessor can't be summed: the first year in today's borders, said", async () => {
    const o = await inwoners("GM0363");
    expect(o.years).toEqual([815_000, 815_000]);
    expect(o.bevolking).toContain("GM0363 2024→2025");
  });

  test("no herindeling: the year itself, no note", async () => {
    const o = await inwoners("GM0373");
    expect(o.years).toEqual([29_000, 30_000]);
    expect(o.bevolking).not.toContain("GM0373");
  });

  test("a provincie is summed over its gemeenten of today, not read in the year's own borders", async () => {
    const o = await inwoners("PV26");
    // GM0344 (+ GM9001 before the merger) + GM0307 (split predecessor: its 2025)
    expect(o.years).toEqual([187_000, 192_000]);
  });

  test("a series takes at most two population requests", async () => {
    await inwoners("GM0362");
    expect(h.calls.filter((c) => c.url.includes("/03759ned/Observations")).length).toBeLessThanOrEqual(2);
  });

  test("an abolished gemeente is not asked for the years after it: one population request", async () => {
    await inwoners("GM0344");
    expect(h.calls.filter((c) => c.url.includes("/03759ned/Observations")).length).toBe(1);
  });

  test("a year the table does not have is named", async () => {
    const o = await call<{ bevolking: string[] }>("politie_crimes", { regions: "GM0373", period: "2026", perInhabitant: true });
    expect(o.bevolking.join(" | ")).toContain("GM0373 2026→2025");
  });
});
