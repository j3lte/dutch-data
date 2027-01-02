/** Regional tables and their classification years, for `within` over several years. */
import type { FakeTable } from "./fake.ts";
import { gebiedenTable } from "./tables.ts";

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

export const TABLES: FakeTable[] = [regional("03759ned"), regional("85999NED"), ...GEBIEDEN];
