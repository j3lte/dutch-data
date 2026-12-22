import { describe, expect, test } from "bun:test";
import { world } from "../../support/effect.ts";
import { call, VO_ROWS, type Obj, type Tables } from "./helpers.ts";

const at = { INSTELLINGSCODE: "00AP", VESTIGINGSCODE: "00", TYPE_PO: "BO" };
const eind = (peiljaar: number, leerjaar: number, score: number | null): Obj => ({ ...at, PEILJAAR: peiljaar, LEERJAAR: leerjaar, DOORSTROOMTOETS_PO: "LIB       ", GEMIDDELDE_UITSLAG: score, AANTAL_LEERLINGEN: 8, AANTAL_ONTHEFFINGEN: null });
const advies = (peiljaar: number, code: number): Obj => ({ ...at, PEILJAAR: peiljaar, ADVIES: code, AANTAL_LEERLINGEN: 6 });
const po: Tables = {
  "Gemiddelde eindscores per vestiging in het bo en sbo": [eind(2023, 8, null), eind(2023, 7, 201.5)],
  "Leerlingen bo en sbo per vestiging naar advies": [advies(2024, 9), advies(2024, 12)],
};
const vo: Tables = {
  "VO-leerlingen per vestiging naar onderwijstype, sector en afdeling.": [{ "BRIN NUMMER": "00AH", VESTIGINGSNUMMER: 0, SCHOOLJAAR: 2018, "AANTAL LEERLINGEN": 4 }],
};
const csvCalls = () => world().calls.filter((c) => c.url.includes("duo.nl/open_onderwijsdata")).length;

describe("primary school profile", () => {
  test("a hidden score is null with a note, and the test rows say the grade", async () => {
    const r = await call("duo_school", { school: "00AP00", niveau: "bo" }, { tables: po });
    expect(r.doorstroomtoets).toEqual([
      { schooljaar: "2023-2024", leerjaar: 7, toets: "LIB", gemiddeldeScore: 201.5, leerlingen: 8, ontheffingen: 0 },
      { schooljaar: "2023-2024", leerjaar: 8, toets: "LIB", gemiddeldeScore: null, leerlingen: 8, ontheffingen: 0 },
    ]);
    expect((r.notes as string[]).join(" ")).toContain("gemiddeldeScore null");
  });

  test("advice codes carry their names, 12 is unknown, and the note says how they were found", async () => {
    const r = await call("duo_school", { school: "00AP00", niveau: "bo" }, { tables: po });
    expect(r.schooladviezen).toEqual([
      { adviescode: 9, advies: "HAVO", "2024-2025": 6 },
      { adviescode: 12, advies: "onbekend (code 12)", "2024-2025": 6 },
    ]);
    expect((r.notes as string[]).join(" ")).toContain("not from a published code list");
  });
});

describe("secondary school profile", () => {
  test("without examens it asks duo.nl nothing and says how to get results", async () => {
    const r = await call("duo_school", { school: "00AH00", niveau: "vo" }, { tables: vo });
    expect(csvCalls()).toBe(0);
    expect(world().calls.some((c) => new URL(c.url).hostname === "duo.nl")).toBe(false);
    expect(r.examens).toContain("examens=true");
    expect(r.examens).toContain("duo_exams");
    expect(r.leerlingenOud).toEqual([{ schooljaar: "2018-2019", aantal: "<5" }]);
  });

  test("with examens=true it gives the pass rates per year", async () => {
    const r = await call("duo_school", { school: VO_ROWS[0]?.VESTIGINGSCODE, niveau: "vo", examens: true, jaren: 1 }, { tables: vo });
    expect((r.examens as Obj[]).map((x) => [x.schooljaar, x.onderwijstype])).toEqual([
      ["2024-2025", "HAVO"],
      ["2024-2025", "VWO"],
    ]);
  });
});
