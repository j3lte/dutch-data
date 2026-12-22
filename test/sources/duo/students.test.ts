import { describe, expect, test } from "bun:test";
import { hoTableName, hoVariant, type StudentsInput } from "../../../src/sources/duo/students.ts";
import { world } from "../../support/effect.ts";
import { call, fails, type Obj, type Tables } from "./helpers.ts";

const input = (o: Partial<StudentsInput>): StudentsInput => ({ onderwijs: "hbo", maat: "ingeschreven", per: "jaar", limit: 25, ...o });

const ho = (jaar: number, gemeente: string, code: string, extra: Obj): Obj => ({
  STUDIEJAAR: jaar,
  PROVINCIENAAM: "Overijssel",
  GEMEENTENUMMER: code,
  GEMEENTENAAM: gemeente,
  TYPE_HOGER_ONDERWIJS: "bachelor",
  INSTELLINGSCODE_ACTUEEL: "25BA",
  INSTELLINGSNAAM_ACTUEEL: "Saxion Hogeschool",
  ONDERDEEL: "TECHNIEK",
  ...extra,
});

const mbo = (jaar: number): Obj => ({
  JAAR: jaar,
  "PROVINCIE INSTELLING": "Overijssel",
  INSTELLINGSCODE: "27DV",
  INSTELLINGSNAAM: "ROC van Twente",
  "GEMEENTENUMMER INSTELLING": "0164",
  "GEMEENTE INSTELLING": "HENGELO",
  BBL: 100,
  BOLDT: -1,
  BOLVT: 200,
  EX: 0,
});

const tables: Tables = {
  "Ingeschrevenen hoger beroepsonderwijs inclusief opleidingsvorm in het domein hoger onderwijs": [
    ho(2024, "Enschede", "0153", { OPLEIDINGSVORM: "VT", AANTAL_INGESCHREVENEN: 500 }),
    ho(2025, "Enschede", "0153", { OPLEIDINGSVORM: "VT", AANTAL_INGESCHREVENEN: 510 }),
    ho(2025, "Enschede", "0153", { OPLEIDINGSVORM: "DT", AANTAL_INGESCHREVENEN: -1 }),
  ],
  "Ingeschrevenen hoger beroepsonderwijs inclusief geslacht in het domein hoger onderwijs": [
    ho(2025, "Enschede", "0153", { GESLACHT: "MAN", AANTAL_INGESCHREVENEN: 300 }),
    ho(2025, "Enschede", "0153", { GESLACHT: "VROUW", AANTAL_INGESCHREVENEN: 212 }),
  ],
  "Studenten per instelling bevoegd gezag plaats gemeente provincie van de instelling en leerweg": [mbo(2024), mbo(2025)],
  "Studenten per instelling plaats van de instelling sectorkamer leerweg opleiding niveau geslacht": [
    { INSTELLINGSCODE: "27DV", INSTELLINGSNAAM: "ROC van Twente", LEERWEG: "BBL", NIVEAU: 2, "ERKENDE OPLEIDING NAAM": "Timmerman", "SECTORKAMER NAAM": "Techniek", MAN2025: 30, VROUW2025: -1 },
  ],
};

describe("which hbo/wo table", () => {
  test("one table per question; sex and programme cannot be combined", () => {
    expect(hoVariant(input({}))).toBe("inclusief opleidingsvorm");
    expect(hoVariant(input({ per: "geslacht" }))).toBe("inclusief geslacht");
    expect(hoVariant(input({ opleiding: "x" }))).toBe("niveau opleiding");
    expect(hoVariant(input({ geslacht: "man", opleiding: "x" }))).toHaveProperty("_tag", "ToolInputError");
  });

  test("table names with DUO's extra words are found", () => {
    const names = ["Inschrijvingen hoger beroepsonderwijs inclusief geslacht", "Ingeschrevenen wetenschappelijk onderwijs niveau opleiding in het domein hoger onderwijs"];
    expect(hoTableName(names, "Ingeschrevenen", "wo", "niveau opleiding")).toBe(names[1]);
    expect(hoTableName(names, "Inschrijvingen", "hbo", "inclusief geslacht")).toBe(names[0]);
  });
});

describe("duo_students", () => {
  test("a series sums one table only; hidden cells give a range", async () => {
    const r = await call("duo_students", { onderwijs: "hbo", gemeente: "Enschede" }, { tables });
    expect(r.rows).toEqual([{ jaar: 2024, aantal: 500 }, { jaar: 2025, aantal: "511-514" }]);
    // the municipality list and one study table
    expect(world().calls.filter((c) => c.url.includes("datastore_search"))).toHaveLength(2);
  });

  test("by sex, newest year", async () => {
    const r = await call("duo_students", { onderwijs: "hbo", per: "geslacht", instelling: "saxion" }, { tables });
    expect([r.jaar, r.totaal]).toEqual([2025, 512]);
    expect(r.rows).toEqual([{ geslacht: "man", aantal: 300 }, { geslacht: "vrouw", aantal: 212 }]);
  });

  test("mbo totals, and sex from the wide table with the institution's municipality", async () => {
    const total = await call("duo_students", { onderwijs: "mbo" }, { tables });
    expect(total.rows).toEqual([{ jaar: 2024, aantal: "301-304" }, { jaar: 2025, aantal: "301-304" }]);
    const sex = await call("duo_students", { onderwijs: "mbo", per: "geslacht", onderdeel: "techniek" }, { tables });
    expect(sex.rows).toEqual([{ geslacht: "man", aantal: 30 }, { geslacht: "vrouw", aantal: "<5" }]);
  });

  test("unknown year, institution or an impossible combination is an error", async () => {
    expect((await fails("duo_students", { onderwijs: "hbo", jaar: 2001 }, { tables })).hint).toContain("2024, 2025");
    expect((await fails("duo_students", { onderwijs: "hbo", instelling: "Saxon Hoge School" }, { tables })).message).toContain("unknown instelling");
    expect((await fails("duo_students", { onderwijs: "mbo", maat: "inschrijvingen" }, { tables })).message).toContain("no inschrijvingen");
  });
});
