import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import type { ToolDef } from "../../../src/core/tool.ts";
import { careCostsTool, healthTool, mortalityTool, vaccinationTool } from "../../../src/sources/rivm/tools.ts";
import { json, testSession, type TestSession } from "../../support/effect.ts";
import { route } from "./fake.ts";

let session: TestSession | undefined;

afterEach(async () => {
  await session?.dispose();
  session = undefined;
});

interface Out {
  [k: string]: unknown;
  gebieden: { code: string; naam: string; soort: string }[];
  regios: { code: string; naam: string }[];
  cijfers: Record<string, unknown>[];
  reeks: Record<string, unknown>[];
  ranglijst: { rang: number; code: string; naam: string; waarde: number }[];
}

function open(): TestSession {
  session ??= testSession({ route });
  return session;
}

function call(tool: ToolDef, input: unknown): Promise<Out> {
  const decoded = Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input);
  return open().run(tool.handler(decoded as never) as Effect.Effect<Out, never, never>);
}

async function fails(tool: ToolDef, input: unknown): Promise<string> {
  const decoded = Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input);
  const error = await open().run(Effect.flip(tool.handler(decoded as never)) as unknown as Effect.Effect<{ message: string; hint?: string }, never, never>);
  return `${error.message} ${error.hint ?? ""}`;
}

interface Req {
  table: string;
  entity: string;
  filter: string;
  select: string[];
}

function requests(): Req[] {
  return open().world.calls.map((c) => {
    const u = new URL(c.url);
    const [, table = "", entity = ""] = /\/OData\/(\w+)\/(\w+)$/.exec(u.pathname) ?? [];
    return { table, entity: entity || "catalog", filter: u.searchParams.get("$filter") ?? "", select: u.searchParams.get("$select")?.split(",") ?? [] };
  });
}

const data = () => requests().filter((r) => r.entity === "TypedDataSet");

describe("rivm_health", () => {
  test("a buurt is shown next to its wijk, gemeente and Nederland with one data request", async () => {
    const out = await call(healthTool, { gebied: "BU01530101" });
    expect(out.gebieden.map((g) => g.code)).toEqual(["BU01530101", "WK015301", "GM0153", "NL01"]);
    expect(out.gebieden.map((g) => g.naam)).toEqual(["City", "Centrum", "Enschede", "Nederland"]);
    expect(out.tabel).toBe("50150NED");
    expect(out.indeling).toBe("2024");
    expect(out.jaar).toBe("2024");
    expect(String(out.let_op)).toContain("Modelschatting");
    expect(data()).toHaveLength(1);
    const [q] = data();
    expect(q?.filter).toContain("WijkenEnBuurten eq 'BU01530101'");
    expect(q?.filter).toContain("WijkenEnBuurten eq 'GM0153    '");
    expect(q?.filter).toContain("Marges eq 'MW00000' and Perioden eq '2024JJ00'");
    expect(q?.filter).not.toContain("Leeftijd");
    expect(q?.select).not.toContain("ZwaarDrinken_39");
    expect(q?.select).not.toContain("Gemeentenaam_1");
    const rokers = out.cijfers.find((r) => r.maat === "Rookt tabak");
    expect(rokers).toMatchObject({ thema: "leefstijl", BU01530101: 31, GM0153: 21, NL01: 20 });
  });

  test("warm: the same question costs no request", async () => {
    await call(healthTool, { gebied: "Enschede" });
    const cold = requests().length;
    await call(healthTool, { gebied: "Enschede" });
    expect(cold).toBeLessThanOrEqual(5);
    expect(requests()).toHaveLength(cold);
  });

  test("one maat with intervals selects only that column", async () => {
    const out = await call(healthTool, { gebied: "Enschede", maat: "roken", marges: true });
    expect(data()[0]?.select).toEqual(["WijkenEnBuurten", "Leeftijd", "Marges", "RooktTabak_35"]);
    expect(out.cijfers).toEqual([{ thema: "leefstijl", maat: "Rookt tabak", GM0153: 21, GM0153_laag: 20, GM0153_hoog: 22, NL01: 20, NL01_laag: 19, NL01_hoog: 21 }]);
  });

  test("a theme shows all its measures and names those without a figure", async () => {
    const out = await call(healthTool, { thema: "leefstijl" });
    expect(out.cijfers.map((r) => r.maat)).toContain("Rookt tabak");
    expect(out.cijfers.map((r) => r.maat)).not.toContain("Zwaar drinken");
    expect(out.niet_gepubliceerd).toEqual(["Zwaar drinken"]);
  });

  test("trend: all years in one request", async () => {
    const out = await call(healthTool, { gebied: "Amsterdam", maat: "eenzaam", trend: true });
    expect(out.reeks.map((r) => r.jaar)).toEqual(["2022", "2024"]);
    expect(data()).toHaveLength(1);
    expect(data()[0]?.filter).not.toContain("Perioden");
    expect(data()[0]?.select).toContain("Perioden");
  });

  test("names: a wijk wins over its buurt, brackets pick the gemeente, ambiguity lists choices", async () => {
    const out = await call(healthTool, { gebied: "Jordaan" });
    expect(out.gebieden[0]).toEqual({ code: "WK0363AB", naam: "Jordaan", soort: "wijk" });
    expect((await call(healthTool, { gebied: "Stadsveld (Enschede)" })).gebieden[0]?.code).toBe("BU01530102");
    expect(await fails(healthTool, { gebied: "Bergen" })).toContain("GM0373");
    expect(await fails(healthTool, { gebied: "Nergenshuizen" })).toContain("no gemeente, wijk or buurt");
  });

  test.each([["Bergen (NH)", "GM0373"], ["Bergen (NH.)", "GM0373"], ["Bergen (L)", "GM0893"], ["Bergen (LI)", "GM0893"]])("the suffix of a gemeente picks one, with or without its dots: %s", async (gebied, code) => {
    expect((await call(healthTool, { gebied })).gebieden[0]?.code).toBe(code);
  });

  test("a fragment of a name is marked as a partial match, a whole name is not", async () => {
    const out = await call(healthTool, { gebied: "Elandsgr", maat: "roken" });
    expect(out.gebieden[0]?.code).toBe("BU0363AB02");
    expect(out.deelmatch).toBe('"Elandsgr" is only part of the name Elandsgracht [BU0363AB02]');
    expect((await call(healthTool, { gebied: "Jordaan", maat: "roken" })).deelmatch).toBeUndefined();
    expect((await call(healthTool, { gebied: "Ter Apel", maat: "roken" })).deelmatch).toBeUndefined();
  });

  test("a buurt without figures gives null, never 0", async () => {
    const out = await call(healthTool, { gebied: "BU01530102", maat: "roken" });
    expect(out.cijfers[0]).toMatchObject({ BU01530102: null, NL01: 20 });
  });

  test("ranking gemeenten: one request with startswith, ranked locally, missing counted", async () => {
    const out = await call(healthTool, { maat: "roken", ranglijst: "gemeenten", top: 2 });
    expect(data()).toHaveLength(1);
    expect(data()[0]?.filter).toContain("startswith(WijkenEnBuurten,'GM')");
    expect(data()[0]?.select).toEqual(["WijkenEnBuurten", "RooktTabak_35"]);
    expect(out.ranglijst.map((r) => [r.rang, r.naam, r.waarde])).toEqual([[1, "Westerwolde", 26], [2, "Schiermonnikoog", 25]]);
    expect(out.aantal_gebieden).toBe(6);
    expect(out.zonder_cijfer).toBe(0);
  });

  test("ranking buurten within a gemeente, lowest first, areas without figures counted", async () => {
    const out = await call(healthTool, { maat: "roken", ranglijst: "buurten", binnen: "Enschede", volgorde: "laag" });
    expect(data()[0]?.filter).toContain("startswith(WijkenEnBuurten,'BU0153')");
    expect(out.ranglijst.map((r) => r.naam)).toEqual(["City"]);
    expect(out.zonder_cijfer).toBe(1);
  });

  test("ranking all wijken asks names for the shown ones only", async () => {
    const out = await call(healthTool, { maat: "roken", ranglijst: "wijken", top: 1 });
    expect(out.ranglijst[0]?.naam).toBe("Wijk 07 Ter Apel");
    expect(requests().at(-1)?.filter).toBe("Key eq 'WK195007  '");
  });

  test("refusals say what to do", async () => {
    expect(await fails(healthTool, { maat: "roken", ranglijst: "buurten" })).toContain("binnen");
    expect(await fails(healthTool, { ranglijst: "gemeenten" })).toContain("maat");
    expect(await fails(healthTool, { trend: true })).toContain("maat");
    expect(await fails(healthTool, { maat: "cholesterol" })).toContain("Closest:");
    expect(await fails(healthTool, { jaar: 2019 })).toContain("2022, 2024");
  });

  test("a measure for one age only is shown for that age and says so", async () => {
    const out = await call(healthTool, { gebied: "Enschede", maat: "broze gezondheid" });
    expect(out.cijfers).toEqual([{ thema: "gezondheid", maat: "Broze gezondheid (65+)", GM0153: 35, NL01: 34 }]);
    expect(String(out.toelichting)).toContain("Niet gepubliceerd voor 18+");
    expect(out.leeftijd).toBe("65+");
    expect(data()).toHaveLength(1);
    const bike = await call(healthTool, { gebied: "Enschede", maat: "Fietsen naar school of werk", trend: true });
    expect(bike.maat).toBe("Fietsen naar school of werk (18-65)");
    expect(bike.reeks).toHaveLength(2);
    expect(bike.leeftijd).toBe("18-65");
  });

  test("an age the user asked for is never replaced: the ages with figures are named", async () => {
    const out = await call(healthTool, { gebied: "Enschede", maat: "broze gezondheid", leeftijd: "18+" });
    expect(out.cijfers).toEqual([]);
    expect(out.niet_gepubliceerd).toEqual(["Broze gezondheid (wel voor 65+)"]);
  });

  test("a ranking on a one-age measure uses that age, one asked for stays", async () => {
    const out = await call(healthTool, { maat: "broze gezondheid", ranglijst: "gemeenten", top: 1 });
    expect(out.maat).toBe("Broze gezondheid (65+)");
    expect(out.leeftijd).toBe("65+");
    expect(out.ranglijst).toHaveLength(1);
    const asked = await call(healthTool, { maat: "broze gezondheid", ranglijst: "gemeenten", leeftijd: "18+" });
    expect(asked.ranglijst).toEqual([]);
    expect(String(asked.toelichting)).toContain("65+");
  });

  test("the trend note: 2012 and 2016 are 18+ too", async () => {
    const out = await call(healthTool, { maat: "eenzaam", trend: true });
    expect(String(out.toelichting)).not.toContain("19 jaar en ouder");
    expect(String(out.toelichting)).toContain("18-jarigen");
  });

  test("everyday forms of a measure", async () => {
    for (const [maat, title] of [["rokers", "Rookt tabak"], ["goede ervaren gezondheid", "Goed ervaren gezondheid"]] as const)
      expect((await call(healthTool, { maat })).cijfers.map((r) => r.maat)).toEqual([title]);
  });

  test("an unknown measure gets the closest titles", async () => {
    expect(await fails(healthTool, { maat: "vapen" })).toContain("Rookt tabak");
    expect((await fails(healthTool, { maat: "geluidsoverlast vliegtuigen" })).slice(0, 200)).toContain("geluidhinder vliegverkeer");
  });

  test("a gebied with a ranking of wijken or buurten ranks within that gemeente", async () => {
    const out = await call(healthTool, { maat: "roken", ranglijst: "buurten", gebied: "Enschede" });
    expect(out.binnen).toBe("Enschede");
    expect(data()[0]?.filter).toContain("startswith(WijkenEnBuurten,'BU0153')");
    expect(await fails(healthTool, { maat: "roken", ranglijst: "gemeenten", gebied: "Enschede" })).toContain("gebied");
    expect(await fails(healthTool, { maat: "roken", ranglijst: "wijken", gebied: "Enschede", binnen: "Amsterdam" })).toContain("gebied");
  });

  test("equal values share a rank and a tie at the cut-off is named", async () => {
    const out = await call(healthTool, { maat: "Zwaar drinken", ranglijst: "gemeenten" });
    expect(out.ranglijst).toEqual([]);
    const tie = await call(healthTool, { maat: "Broze gezondheid", ranglijst: "gemeenten", top: 2, leeftijd: "65+" });
    expect(tie.ranglijst.map((r) => r.rang)).toEqual([1, 2]);
  });

  test("a wijk and buurt name in brackets searches every gemeente of that name", async () => {
    const out = await call(healthTool, { gebied: "Egmond aan Zee (Bergen)" });
    expect(out.gebieden[0]?.code).toBe("WK037304");
  });

  test("a wijk titled 'Wijk 07 X' wins over the buurt X inside it, and the buurt is named", async () => {
    const out = await call(healthTool, { gebied: "Ter Apel" });
    expect(out.gebieden[0]?.code).toBe("WK195007");
    expect(String(out.ook_mogelijk)).toContain("BU19500700");
  });
});

describe("rivm_vaccination", () => {
  test("all vaccines for a gemeente and Nederland in one data request", async () => {
    const out = await call(vaccinationTool, { regio: "Enschede" });
    expect(out.regios.map((r) => r.code)).toEqual(["GM0153", "NL01"]);
    expect(out.jaar).toBe("2026*");
    expect(out.cijfers.find((r) => r.vaccin === "BMR basisimmuun (2 jaar)")).toEqual({ vaccin: "BMR basisimmuun (2 jaar)", jaar: "2026*", GM0153: 83, NL01: 80 });
    expect(data()).toHaveLength(1);
    expect(data()[0]?.filter).toBe("(RegioS eq 'GM0153' or RegioS eq 'NL01  ') and Perioden eq '2026JJ00'");
    expect(data()[0]?.select).toEqual(["Vaccinaties", "RegioS", "Perioden", "VaccinatiegraadMetLeeftijdsgrens_3"]);
  });

  test("trend of an everyday word, without age limit", async () => {
    const out = await call(vaccinationTool, { regio: "GGD Utrecht", vaccin: "mazelen", trend: true, leeftijdsgrens: false });
    expect(out.cijfers.filter((r) => String(r.vaccin).includes("basisimmuun")).map((r) => [r.jaar, r.GG3406])).toEqual([["2022*", 91], ["2023*", 91], ["2024*", 91], ["2025*", 91], ["2026*", 91]]);
    expect(data()[0]?.filter).toContain("(Vaccinaties eq 'A028771' or Vaccinaties eq 'A028779')");
  });

  test("ranking gemeenten on one vaccine: lowest first, missing counted", async () => {
    const out = await call(vaccinationTool, { vaccin: "BMR basisimmuun", ranglijst: true, top: 2 });
    expect(data()[0]?.filter).toBe("startswith(RegioS,'GM') and Vaccinaties eq 'A028771' and Perioden eq '2026JJ00'");
    expect(out.ranglijst.map((r) => r.naam)).toEqual(["Enschede", "Amsterdam"]);
    expect(out.aantal_gemeenten).toBe(4);
    expect(out.zonder_cijfer).toBe(1);
  });

  test("a ranking needs exactly one vaccine", async () => {
    expect(await fails(vaccinationTool, { vaccin: "HPV", ranglijst: true })).toContain("HPV volledig jongens (11 jaar)");
    expect(await fails(vaccinationTool, { ranglijst: true })).toContain("vaccin");
    expect(await fails(vaccinationTool, { vaccin: "cholera" })).toContain("BMR basisimmuun");
  });

  const shown = async (vaccin: string) => [...new Set((await call(vaccinationTool, { vaccin })).cijfers.map((r) => String(r.vaccin)))];

  test("everyday words show every vaccine against that disease", async () => {
    const dktp = await shown("dktp");
    expect(dktp).toContain("DKTP basisimmuun (2 jaar)");
    expect(dktp).toContain("D(K)TP volledig (10 jaar)");
    expect(await shown("polio")).toEqual(dktp);
    expect((await shown("kinkhoest")).join()).toContain("Maternale DKT");
    const men = await shown("meningokokken");
    expect(men.join()).toContain("MenC/ACWY");
    expect(men.join()).toContain("MenACWY volledig (15 jaar)");
  });

  test("titles carry no footnote marks", async () => {
    for (const title of await shown("maternale")) expect(title).not.toMatch(/[#^]/);
  });

  test("a regio with a ranking is refused", async () => {
    expect(await fails(vaccinationTool, { vaccin: "BMR basisimmuun", ranglijst: true, regio: "Enschede" })).toContain("regio");
  });

  test("the notes fit the years shown", async () => {
    const now = await call(vaccinationTool, { regio: "Enschede" });
    expect(String(now.let_op)).toContain("ligt hoger");
    expect(String(now.let_op)).toContain("toestemming");
    expect(String(now.let_op)).toContain("voorlopig");
    const before = await call(vaccinationTool, { regio: "Enschede", jaar: 2021 });
    expect(before.jaar).toBe("2021");
    expect(String(before.let_op)).not.toContain("ligt hoger");
    expect(await fails(vaccinationTool, { jaar: 2021, leeftijdsgrens: false })).toContain("2022");
  });

  test("maternal flu exists per GGD only", async () => {
    expect(await fails(vaccinationTool, { vaccin: "griep", ranglijst: true })).toContain("GGD");
    const out = await call(vaccinationTool, { vaccin: "griep", regio: "Enschede" });
    expect(String(out.toelichting)).toContain("GGD");
  });
});

describe("rivm_mortality", () => {
  test("Nederland: yearly counts and rates per cause, padded keys, causes without a figure named", async () => {
    const out = await call(mortalityTool, { geslacht: "mannen" });
    expect(out.tabel).toBe("50153NED");
    expect(out.indeling).toBe("2024");
    expect(out.cijfers).toHaveLength(6);
    expect(out.cijfers[0]).toMatchObject({ regio: "NL01", periode: "2024", overledenen: 100, per_10000: 9.5 });
    expect(out.zonder_cijfer_oorzaken).toEqual(["Dementie"]);
    expect(data()[0]?.filter).toBe("RegioS eq 'NL01  ' and Geslacht eq '3000   ' and Leeftijd eq '10000' and Perioden eq '2024JJ00'");
  });

  test("a cause trend keeps years apart from four-year sums", async () => {
    const out = await call(mortalityTool, { oorzaak: "kanker", trend: true });
    expect(out.cijfers.map((r) => r.periode).slice(-2)).toEqual(["2023", "2024"]);
    expect(out.cijfers.every((r) => !String(r.periode).includes("-"))).toBe(true);
  });

  for (const [wanted, code] of [["zelfdoding", "A045696"], ["zelfmoord", "A045696"], ["longkanker", "A045626"], ["borstkanker", "A045628"], ["darmkanker", "A025544"], ["prostaatkanker", "A045632"], ["beroerte", "A045655"], ["diabetes", "A045640"]] as const)
    test(`${wanted} comes from the yearly detailed table for Nederland`, async () => {
      const out = await call(mortalityTool, { oorzaak: wanted });
      expect(out.tabel).toBe("50155NED");
      expect(out.cijfers).toEqual([expect.objectContaining({ regio: "NL01", periode: "2024", per_10000: 100, direct_gestandaardiseerd: 112, cmf: 110 })]);
      expect(data()).toHaveLength(1);
      expect(data()[0]?.filter).toContain(`Doodsoorzaak eq '${code}'`);
    });

  test("a detailed cause for a GGD region and as four-year period", async () => {
    expect((await call(mortalityTool, { regio: "GGD Utrecht", oorzaak: "longkanker" })).tabel).toBe("50155NED");
    const four = await call(mortalityTool, { oorzaak: "zelfdoding", jaar: "2021-2024" });
    expect(four.tabel).toBe("50154NED");
    expect(four.cijfers).toEqual([expect.objectContaining({ periode: "2021-2024", per_10000: 100 })]);
  });

  test("hyphens do not matter, and 'alle' is every cause", async () => {
    const heart = await call(mortalityTool, { oorzaak: "hart- en vaatziekten" });
    expect(heart.tabel).toBe("50153NED");
    expect(heart.cijfers).toHaveLength(1);
    expect((await call(mortalityTool, { oorzaak: "alle" })).cijfers.length).toBe(6);
  });

  test("dementia has no counts: yearly rates from the detailed table", async () => {
    const out = await call(mortalityTool, { oorzaak: "dementie" });
    expect(out.tabel).toBe("50155NED");
    expect(out.cijfers).toEqual([expect.objectContaining({ periode: "2024", per_10000: 100 })]);
    const trend = await call(mortalityTool, { oorzaak: "dementie", trend: true });
    expect(trend.cijfers[0]?.periode).toBe("1996");
  });

  test("a suppressed period stays in the trend as null", async () => {
    const out = await call(mortalityTool, { regio: "GGD Utrecht", oorzaak: "vervoersongevallen", trend: true });
    expect(out.cijfers.find((r) => r.regio === "GG3406" && r.periode === "2023")).toMatchObject({ per_10000: null });
  });

  test("age split only for the main causes", async () => {
    expect(await fails(mortalityTool, { oorzaak: "longkanker", leeftijd: "0 jaar" })).toContain("main causes");
  });

  test("age classes: 85+ is a class, 65+ is not", async () => {
    await call(mortalityTool, { leeftijd: "85+" });
    expect(data()[0]?.filter).toContain("Leeftijd eq '21800'");
    const no = await fails(mortalityTool, { leeftijd: "65+" });
    expect(no).toContain("65 tot 70 jaar");
    expect(no).toContain("85 jaar of ouder");
  });

  test("a gemeente gets causes from the four-year indicator table: a year takes the newest period with it", async () => {
    const out = await call(mortalityTool, { regio: "Enschede", jaar: "2023" });
    expect(out.tabel).toBe("50154NED");
    expect([...new Set(out.cijfers.map((r) => r.periode))]).toEqual(["2021-2024"]);
    expect(out.cijfers[0]).toMatchObject({ regio: "GM0153", per_10000: 100, direct_gestandaardiseerd: 112, cmf: 110 });
    expect(String(out.toelichting)).toContain("nieuwste vierjaarsperiode");
    expect(String(out.toelichting)).toContain("NL 2024 = 100");
    expect(data()).toHaveLength(1);
    expect(data()[0]?.filter).toContain("Perioden eq '2021G400'");
  });

  test("a four-year trend says its periods overlap", async () => {
    const out = await call(mortalityTool, { regio: "Enschede", oorzaak: "kanker", trend: true });
    expect(out.cijfers.filter((r) => r.regio === "GM0153")).toHaveLength(26);
    expect(String(out.toelichting)).toContain("overlappen");
  });

  test("four-year counts are said to be a sum", async () => {
    const out = await call(mortalityTool, { jaar: "2021-2024" });
    expect(out.cijfers[0]).toMatchObject({ periode: "2021-2024", overledenen: 400 });
    expect(String(out.toelichting)).toContain("som over vier jaar");
  });

  test("a gemeente's total deaths are yearly; a cause without figures says so", async () => {
    expect((await call(mortalityTool, { regio: "Enschede", oorzaak: "totaal" })).tabel).toBe("50153NED");
    const out = await call(mortalityTool, { regio: "Enschede", oorzaak: "zelfdoding" });
    expect(out.cijfers.map((r) => r.regio)).toEqual(["NL01"]);
    expect(out.zonder_cijfer).toEqual(["Enschede"]);
    expect(String(out.toelichting)).toContain("hoofdgroepen");
  });

  test("per gemeente no sex or age split", async () => {
    expect(await fails(mortalityTool, { regio: "Enschede", geslacht: "vrouwen" })).toContain("totals");
    expect(await fails(mortalityTool, { regio: "Enschede", leeftijd: "0 jaar" })).toContain("age");
  });

  test("life expectancy: gemeente gives four-year periods for both", async () => {
    const out = await call(mortalityTool, { regio: "Enschede", wat: "levensverwachting", marges: true });
    expect(out.cijfers).toEqual([
      { regio: "GM0153", periode: "2021-2024", jaren: 80, jaren_laag: 79.8, jaren_hoog: 80.2 },
      { regio: "NL01", periode: "2021-2024", jaren: 80, jaren_laag: 79.8, jaren_hoog: 80.2 },
    ]);
    expect(out.indeling).toBe("2024");
    expect(data()).toHaveLength(1);
  });

  test("life expectancy at 65 for Nederland is yearly", async () => {
    const out = await call(mortalityTool, { wat: "levensverwachting", leeftijd: "65", geslacht: "vrouwen" });
    expect(out.cijfers).toEqual([{ regio: "NL01", periode: "2024", jaren: 19 }]);
    expect(await fails(mortalityTool, { wat: "levensverwachting", leeftijd: "30" })).toContain("0 or 65");
  });
});

describe("rivm_care_costs", () => {
  test("labels come from the column descriptions; newest year with figures; one data request", async () => {
    const out = await call(careCostsTool, { gebied: "Enschede" });
    expect(out.jaar).toBe("2022");
    expect(out.cijfers.map((r) => r.zorg)).toEqual(["totale zorg", "GGZ(geestelijke gezondheidszorg)", "totale zorg", "GGZ(geestelijke gezondheidszorg)"]);
    expect(out.cijfers[0]).toEqual({ gebied: "GM0153", zorg: "totale zorg", jaar: "2022", kosten: 3000, kosten_per_10000: 150, patienten: 1000, patienten_per_10000: 50 });
    expect(out.gebieden.map((g) => [g.code, (g as unknown as { ses_woa: number | null }).ses_woa])).toEqual([["GM0153", 0.1], ["NL01", null]]);
    expect(data()).toHaveLength(1);
    expect(data()[0]?.select).not.toContain("ZorgkostenXyzKosten_30");
  });

  test("one type as trend", async () => {
    const out = await call(careCostsTool, { gebied: "Enschede", zorgsoort: "ggz", trend: true });
    expect(data()[0]?.select).not.toContain("ZorgkostenAlezorgKosten_2");
    expect(out.cijfers.filter((r) => r.gebied === "GM0153").map((r) => r.jaar)).toEqual(["2020", "2021", "2022"]);
  });

  test("refusals say what there is", async () => {
    expect(await fails(careCostsTool, { jaar: 2023 })).toContain("2020, 2021, 2022");
    expect(await fails(careCostsTool, { zorgsoort: "apotheek" })).toContain("totale zorg");
    expect(await fails(careCostsTool, { trend: true })).toContain("zorgsoort");
  });

  test("one request filtered on the period; a year asks only that year", async () => {
    await call(careCostsTool, { gebied: "Enschede" });
    expect(data()).toHaveLength(1);
    expect(data()[0]?.filter).toContain("Perioden eq '2021JJ00' or Perioden eq '2022JJ00' or Perioden eq '2023JJ00'");
    await call(careCostsTool, { gebied: "Enschede", jaar: 2021 });
    expect(data()[1]?.filter).toContain("and Perioden eq '2021JJ00'");
  });

  test("wijk rates are not comparable with gemeente rates, and an impossible rate is flagged", async () => {
    const out = await call(careCostsTool, { gebied: "Ter Apel" });
    expect(String(out.let_op)).toContain("niet exact te vergelijken");
    expect(out.waarschuwingen).toEqual(["GM1950 totale zorg 2022: 11830 patiënten per 10 000 inwoners, meer dan er inwoners zijn."]);
    const gm = await call(careCostsTool, { gebied: "Enschede" });
    expect(String(gm.let_op)).not.toContain("niet exact te vergelijken");
    expect(gm.waarschuwingen).toBeUndefined();
  });

  test("the GGZ break in 2021 is noted", async () => {
    const out = await call(careCostsTool, { gebied: "Enschede", zorgsoort: "ggz", trend: true });
    expect(String(out.toelichting)).toContain("2021");
    const other = await call(careCostsTool, { gebied: "Enschede", zorgsoort: "totale zorg", trend: true });
    expect(other.toelichting).toBeUndefined();
  });
});

describe("arguments that would be ignored are refused", () => {
  const cases: [ToolDef, Record<string, unknown>][] = [
    [healthTool, { maat: "roken", trend: true, jaar: 2022 }],
    [healthTool, { maat: "roken", ranglijst: "gemeenten", marges: true }],
    [healthTool, { maat: "roken", thema: "leefstijl" }],
    [vaccinationTool, { vaccin: "BMR basisimmuun", trend: true, jaar: 2022 }],
    [mortalityTool, { oorzaak: "kanker", trend: true, jaar: "2024" }],
    [mortalityTool, { wat: "levensverwachting", oorzaak: "kanker" }],
    [mortalityTool, { marges: true }],
    [careCostsTool, { zorgsoort: "ggz", trend: true, jaar: 2022 }],
  ];
  for (const [tool, input] of cases)
    test(`${tool.name} ${JSON.stringify(input)}`, async () => {
      const message = await fails(tool, input);
      expect(message).toMatch(/drop|choose|only|pass/i);
      expect(requests()).toHaveLength(0);
    });
});

describe("requests stay small", () => {
  const properties = () => open().world.calls.filter((c) => c.url.includes("/DataProperties")).map((c) => new URL(c.url).searchParams.get("$select"));

  test("column descriptions are fetched only where they label something", async () => {
    await call(healthTool, { gebied: "Enschede" });
    expect(properties()).toEqual(["Key,Title,Type"]);
    await call(careCostsTool, { gebied: "Enschede" });
    expect(properties()[1]).toContain("Description");
  });

  test("life expectancy names a region without a figure", async () => {
    session = testSession({
      route: async (u, init) => {
        const r = await route(u, init);
        if (!r || !u.pathname.endsWith("/TypedDataSet")) return r;
        const body = (await r.json()) as { value: Record<string, unknown>[] };
        return json({ value: body.value.filter((x) => !String(Object.values(x)).includes("GM0153")) });
      },
    });
    const out = await call(mortalityTool, { regio: "Enschede", wat: "levensverwachting" });
    expect(out.cijfers.map((r) => r.regio)).toEqual(["NL01"]);
    expect(out.zonder_cijfer).toEqual(["Enschede"]);
  });

  test("life expectancy and deaths share one region list", async () => {
    await call(mortalityTool, {});
    await call(mortalityTool, { wat: "levensverwachting" });
    expect(requests().filter((r) => r.entity === "RegioS")).toHaveLength(1);
  });
});
