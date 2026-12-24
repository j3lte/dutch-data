/**
 * `within` over several years (review 2026-12-22): only the first and the last classification are read, gemeenten that
 * existed in between come from the herindelingen, and a region the first year lacks does not fail the call.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { geoSel } from "../../../src/sources/cbs/regions.ts";
import { getMeta } from "../../../src/sources/cbs/meta.ts";
import { fakeCbs, type FakeTable } from "../../fixtures/cbs/fake.ts";
import { gebiedenTable } from "../../fixtures/cbs/tables.ts";
import { runDriven, world } from "../../support/effect.ts";

type Rows = Parameters<typeof gebiedenTable>[2];

function vr(code: string, naam: string, ggd = "GG0001", ggdNaam = "GGD Oud") {
  return { PV0001: "PV26", PV0002: "Utrecht", VR0001: code, VR0002: naam, GG0001: ggd, GG0002: ggdNaam, INW: 1 };
}

const IN = vr("VR09", "Utrecht");
const NEW = vr("VR09", "Utrecht", "GG0002", "GGD Nieuw");
const OUT = { ...vr("VR13", "Amsterdam-Amstelland", "GG0003", "GGD Elders"), PV0001: "PV27", PV0002: "Noord-Holland" };
const CODES = ["GM0001", "GM0002", "GM0003", "GM0004", "GM0009", "GM0344"];

function year(y: string, rows: Rows): FakeTable {
  return gebiedenTable(`9${y}NED`, y, rows, CODES.filter((c) => c !== "GM0344" && rows?.[c]).map((id) => ({ id, title: id })));
}

/** A and B (GM0001, GM0002) became GM0003 in 2021; that and the outsider GM0009 became GM0004 in 2024. */
const GEBIEDEN = [
  year("2019", { GM0344: IN, GM0001: IN, GM0002: IN, GM0009: OUT }),
  ...["2020", "2021", "2022", "2023", "2024"].map((y) => year(y, { GM0344: IN })),
  year("2025", { GM0344: NEW, GM0004: NEW }),
];

function formed(datum: string, ...from: string[]): string {
  return `Ontstaan per ${datum}, ontvangen van:\r\n${from.map((c) => `- X (${c}),\r\n... 1 hectare\r\n`).join("")}`;
}
function gone(datum: string): string {
  return `Opgeheven per ${datum}, overgegaan naar:\r\n`;
}

const DESCRIPTIONS: Record<string, string> = {
  GM0001: gone("01-01-2021"),
  GM0002: gone("01-01-2021"),
  GM0003: `${gone("01-01-2024")}\r\n${formed("01-01-2021", "GM0001", "GM0002")}`,
  GM0004: formed("01-01-2024", "GM0003", "GM0009"),
  GM0009: gone("01-01-2024"),
};

const YEARS = ["2019", "2020", "2021", "2022", "2023", "2024", "2025"];

function regional(id: string): FakeTable {
  return {
    id,
    title: id,
    backend: "v4",
    dims: [
      { id: "RegioS", kind: "GeoDimension", codes: CODES.map((c) => ({ id: c, title: c, description: DESCRIPTIONS[c] ?? "" })) },
      { id: "Perioden", kind: "TimeDimension", codes: YEARS.map((y) => ({ id: `${y}JJ00`, title: y })) },
    ],
    measures: [{ id: "M1", title: "Aantal" }],
    value: () => 1,
  };
}

const TABLES = [regional("03759ned"), regional("85999NED"), ...GEBIEDEN];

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
