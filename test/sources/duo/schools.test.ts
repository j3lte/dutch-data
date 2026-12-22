import { describe, expect, test } from "bun:test";
import { BO_ROWS, call, fails, type Obj } from "./helpers.ts";

const names = (r: Obj): string[] => (r.scholen as Obj[]).map((s) => String(s.naam));

describe("duo_schools", () => {
  test("gemeente by name, alias or GM code", async () => {
    expect(names(await call("duo_schools", { gemeente: "enschede", niveau: "bo" }))).toEqual(["De Verwondering", "De Verwondering Noord"]);
    expect((await call("duo_schools", { gemeente: "GM0153", niveau: "bo" })).totaal).toBe(2);
    expect(names(await call("duo_schools", { gemeente: "Den Haag", niveau: "bo" }))).toEqual(["Haagse School"]);
  });

  test("name words, postcode, board; paging", async () => {
    const r = await call("duo_schools", { zoek: "verwond", postcode: "7511 aa", bestuur: "voorbeeld", niveau: "bo", limit: 1 });
    expect([r.totaal, r.volgende]).toEqual([2, 1]);
    expect((r.scholen as Obj[])[0]).toMatchObject({ brin: "32JK00", bestuur: "Stichting Voorbeeldonderwijs", website: "www.example.nl" });
  });

  test("an unknown gemeente, place or school is an error with near names, never an empty list", async () => {
    expect((await fails("duo_schools", { gemeente: "Enschedee" })).hint).toContain("ENSCHEDE");
    expect((await fails("duo_schools", { plaats: "Glanerbrg", niveau: "bo" })).hint).toContain("GLANERBRUG");
    expect((await fails("duo_schools", { zoek: "nergens", niveau: "bo" })).message).toContain('unknown school "nergens"');
  });

  test("a town that is no municipality names the municipality it is in", async () => {
    const e = await fails("duo_schools", { gemeente: "Weesp" });
    expect(e.hint).toContain("gemeente AMSTERDAM");
  });
});

describe("duo_school", () => {
  const po = {
    "Leerlingen po per vestiging": [
      { INSTELLINGSCODE: "00AP", VESTIGINGSCODE: "00", PEILJAAR: 2024, AANTAL_LEERLINGEN: 89 },
      { INSTELLINGSCODE: "00AP", VESTIGINGSCODE: "00", PEILJAAR: 2025, AANTAL_LEERLINGEN: 84 },
    ],
    "Leerlingen bo en sbo per vestiging naar advies": [{ INSTELLINGSCODE: "00AP", VESTIGINGSCODE: "00", PEILJAAR: 2024, ADVIES: 11, AANTAL_LEERLINGEN: -1 }],
  };

  test("series carry their school year; a failing or empty part is noted, the rest stays", async () => {
    const r = await call("duo_school", { school: "00AP", niveau: "bo" }, { tables: po });
    expect(r.leerlingen).toEqual([{ schooljaar: "2024-2025", aantal: 89 }, { schooljaar: "2025-2026", aantal: 84 }]);
    expect(r.schooladviezen).toEqual([{ adviescode: 11, advies: "VWO", "2024-2025": "<5" }]);
    expect((r.doorstroomtoets as Obj).fout).toContain("404");
    expect((r.school as Obj).gemeentecode).toBe("GM0637");
  });

  test("a code with several locations asks which one", async () => {
    const e = await fails("duo_school", { school: "32JK", niveau: "bo" });
    expect(e.message).toContain("2 locations");
    expect(e.hint).toContain("32JK01");
  });

  test("an unknown name lists near names", async () => {
    expect((await fails("duo_school", { school: "WereldWys", niveau: "bo" })).hint).toContain("WereldWijs");
  });
});

describe("places and words", () => {
  const towns = {
    "Alle vestigingen in het basisonderwijs": [
      ...BO_ROWS,
      { ...BO_ROWS[1], VESTIGINGSCODE: "50AA00", VESTIGINGSNAAM: "Twickel", PLAATSNAAM: "HENGELO OV", GEMEENTENUMMER: "0164", GEMEENTENAAM: "HENGELO" },
      { ...BO_ROWS[1], VESTIGINGSCODE: "51AA00", VESTIGINGSNAAM: "Dorpsschool", PLAATSNAAM: "NUENEN", GEMEENTENUMMER: "0820", GEMEENTENAAM: "NUENEN CA" },
    ],
  };

  test("plaats without DUO's province letters, gemeente without its suffix", async () => {
    expect(names(await call("duo_schools", { plaats: "Hengelo", niveau: "bo" }, { tables: towns }))).toEqual(["Twickel"]);
    expect((await call("duo_schools", { gemeente: "Nuenen", niveau: "bo" }, { tables: towns })).gemeente).toBe("NUENEN CA (GM0820)");
  });

  test("search text without words is an input error", async () => {
    for (const input of [{ zoek: "!!" }, { bestuur: "&" }]) expect((await fails("duo_schools", input))._tag).toBe("SchemaError");
  });

  test("a denomination that secondary schools do not use is said, not silently dropped", async () => {
    const r = await call("duo_schools", { denominatie: "Gereformeerd vrijgemaakt" });
    expect((r.notes as string[]).join(" ")).toContain("secondary schools");
  });
});
