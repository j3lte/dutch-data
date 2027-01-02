/**
 * `within` over several years (review 2026-12-22): only the first and the last classification are read, gemeenten that
 * existed in between come from the herindelingen, and a region the first year lacks does not fail the call.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { geoSel } from "../../../src/sources/cbs/regions.ts";
import { getMeta } from "../../../src/sources/cbs/meta.ts";
import { fakeCbs } from "../../fixtures/cbs/fake.ts";
import { TABLES } from "../../fixtures/cbs/within-years.ts";
import { runDriven, world } from "../../support/effect.ts";

async function select(within: string, period: string): Promise<{ codes: string[]; notes: string[] }> {
  const notes: string[] = [];
  const sel = await runDriven(
    Effect.flatMap(getMeta("85999NED"), (meta) => geoSel(meta, { within, period, notes })),
    { route: fakeCbs(TABLES) },
  );
  return { codes: String(sel).split(",").sort(), notes };
}

function loadedYears(): string[] {
  const out = new Set<string>();
  for (const c of world().calls) {
    const y = c.url.match(/\/9(20\d\d)NED\//)?.[1];
    if (y) out.add(y);
  }
  return [...out].sort();
}

function requests(): number {
  return world().calls.filter((c) => /\/9(20\d\d)NED\/|\/03759ned\/RegioSCodes/.test(c.url)).length;
}

describe("within over several years", () => {
  test("only the first and last classification, plus the gemeenten that existed in between", async () => {
    const r = await select("VR09", "2019..2025");
    // GM0009 was outside the region in 2019: not a member
    expect(r.codes).toEqual(["GM0001", "GM0002", "GM0003", "GM0004", "GM0344"]);
    expect(loadedYears()).toEqual(["2019", "2025"]);
    expect(requests()).toBeLessThanOrEqual(17);
    expect(r.notes).toEqual(["within VR09: the gemeenten of 2019 to 2025 combined"]);
  });

  test("a region the first year lacks: the last year's gemeenten and their predecessors in the same provincie, said", async () => {
    const r = await select("GGD Nieuw", "2019..2025");
    // GM0009 lay in another provincie in 2019, like Leerdam and Zederik before Vijfheerenlanden
    expect(r.codes).toEqual(["GM0001", "GM0002", "GM0003", "GM0004", "GM0344"]);
    expect(loadedYears()).toEqual(["2019", "2025"]);
    expect(requests()).toBeLessThanOrEqual(17);
    expect(r.notes).toEqual(["within GGD Nieuw: not in the Gebieden in Nederland of 2019; the gemeenten of 2025 and their predecessors in the same provincie"]);
  });

  test("a region the last year lacks: the first year's gemeenten, said", async () => {
    const r = await select("GGD Oud", "2019..2025");
    expect(r.codes).toEqual(["GM0001", "GM0002", "GM0344"]);
    expect(r.notes).toEqual(["within GGD Oud: not in the Gebieden in Nederland of 2025; the gemeenten of 2019"]);
  });

  test("a region neither year has is an input error", async () => {
    await expect(select("GGD Niets", "2019..2025")).rejects.toThrow(/not found as a region/);
  });
});
