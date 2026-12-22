/**
 * The names a registration can hold that must keep it out of "without": each case is a name of the register file that a
 * list of parts once missed. A row that is in the answer is one the tool calls free of the ingredient.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { file, row, shared, type Obj } from "./helpers.ts";

interface Case {
  stof?: string;
  hulp?: string;
}

const UNKNOWN: readonly Case[] = [
  { hulp: "100000079864" },
  { hulp: "100000131025" },
  { hulp: "COMPOSITION UNKNOWN (RI)" },
  { hulp: "INKT MET ONBEKENDE SAMENSTELLING" },
  { hulp: "EXCIPIENTS IN ACTIVE INGREDIENT MIXTURES (RI)" },
  { hulp: "OPADRY OY-8215 [GREY] {MIXTURE OF 6 INGREDIENTS} (RI)" },
  { hulp: "ZWARTE INKT" },
  { hulp: "AARDBEIENSMAAKSTOF" },
  // a name newer than this version of the table
  { hulp: "NOOIT EERDER GEZIENE HULPSTOF" },
  { stof: "NOOIT EERDER GEZIENE WERKZAME STOF" },
];

/** Per ingredient: the rows that must not be called without it. */
const AVOIDED: Readonly<Record<string, readonly Case[]>> = {
  pinda: [{ stof: "ARACHIS HYPOGAEA SEMEN LICHT GEROOSTERD GEDEELTELIJK ONTVET, GEPOEDERD" }],
  ei: [{ stof: "LEVEND VERZWAKT GELE KOORTSVIRUSVACCIN, STAM 17D-204 GEPRODUCEERD IN GESPECIFICEERDE PATHOGEENVRIJE KIPPENEMBRYO'S" }, { stof: "HEPATITIS A VIRUSANTIGEEN, GEINACTIVEERD" }],
  vis: [{ stof: "TRIGLYCERIDEN MET OMEGA-3-VETZUREN" }, { stof: "PROTAMINESULFAAT" }, { hulp: "PROTAMINESULFAAT" }, { hulp: "SQUALEEN" }, { hulp: "GELATIN, HYDROLYZED (RI)" }, { hulp: "COLLAGEEN, EQUINE" }, { hulp: "POLYGELINE" }],
  gelatine: [{ hulp: "GELATIN, HYDROLYZED (RI)" }, { hulp: "COLLAGEEN, EQUINE" }, { hulp: "POLYGELINE" }],
  fructose: [{ hulp: "ISOMALT (E 953)" }, { hulp: "MALTITOL (E 965)" }, { hulp: "MALTITOL, VLOEIBAAR (E 965)" }, { hulp: "ISOMALTULOSE" }, { stof: "LACTITOL 1-WATER (E 966)" }],
  ricinusolie: [{ hulp: "MACROGOLGLYCEROLHYDROXYSTEARAAT" }, { hulp: "STEROTEX K (RI)" }],
  glucose: [{ hulp: "DEXTRATEN" }, { hulp: "SACCHAROSE" }, { hulp: "MALTOSE 1-WATER" }],
  suiker: [{ hulp: "DEXTRATEN" }, { hulp: "ZWARTEBESSENSIROOP" }],
  azokleurstoffen: [{ hulp: "PIGMENT GEEL 95" }, { hulp: "RODE INKT" }, { hulp: "COLOUR MIXTURE ORANGE M-1-3509 {MIXTURE CONTAINING 5 SOLID INGREDIENTS } (RI)" }],
  melk: [{ hulp: "VANILLA CUSTARD FLAVOUR 75016-32 Givaudan-Roure" }, { hulp: "ZOET EN ROMIG SMAAKSTOF" }],
  soja: [{ hulp: "PHOSAL 53 MCT" }, { hulp: "STEROTEX K (RI)" }],
  gluten: [{ hulp: "AMYLOPECTIN (RI)" }, { hulp: "GLUCOSE, VLOEIBAAR" }],
  benzoaat: [{ hulp: "BENZYLBENZOAAT" }],
  titaandioxide: [{ hulp: "TITAANDIOXIDE (E 171)" }],
};

const ALL = [...UNKNOWN, ...Object.values(AVOIDED).flat()];
const key = (c: Case) => `${c.stof ?? ""}|${c.hulp ?? ""}`;
const numberOf = new Map([...new Set(ALL.map(key))].map((k, i) => [k, String(800_001 + i)]));
const PLAIN = "800900";

function testRow(number: string, c: Case): string {
  return row({
    REGISTRATIENUMMER: number,
    SOORT: "RVG ",
    PRODUCTNAAM: `Testrij ${number}`,
    AFLEVERSTATUS: "Uitsluitend recept",
    WERKZAMESTOFFEN: c.stof ?? "PARACETAMOL",
    HULPSTOFFEN: c.hulp ?? "CELLULOSE, MICROKRISTALLIJN (E 460(i))",
  });
}

const extra = [...numberOf].map(([k, number]) => {
  const [stof, hulp] = k.split("|");
  return testRow(number, { ...(stof ? { stof } : {}), ...(hulp ? { hulp } : {}) });
});
const s = shared({ body: file([...extra, testRow(PLAIN, {})]) });
afterAll(() => s.dispose());

async function calledWithout(term: string): Promise<string[]> {
  const r = await s.call("cbg_search", { tekst: "Testrij", zonder: [term], max: 100 });
  return (r.rows as Obj[]).map((x) => x.nummer as string);
}

const expected = (c: Case) => numberOf.get(key(c)) as string;

describe("cbg_search zonder, the cases that must fail safe", () => {
  for (const [term, cases] of Object.entries(AVOIDED)) {
    test(term, async () => {
      const without = await calledWithout(term);
      expect(without).toContain(PLAIN);
      for (const c of cases) expect([key(c), without.includes(expected(c))]).toEqual([key(c), false]);
    });
  }

  test("an unknown content or a new name is never without anything", async () => {
    for (const term of Object.keys(AVOIDED)) {
      const without = await calledWithout(term);
      for (const c of UNKNOWN) expect([term, key(c), without.includes(expected(c))]).toEqual([term, key(c), false]);
    }
  });
});

describe("cbg_search zonder, what it accepts", () => {
  test("only supported ingredients; anything else is refused with the list, never answered from the text", async () => {
    for (const term of ["macrogol", "zetmeel", "varken", "cochenille", "povidon"]) {
      const e = await s.fails("cbg_search", { zonder: [term] });
      expect([term, e._tag]).toEqual([term, "ToolInputError"]);
      expect(e.hint).toContain("gluten");
      expect(e.hint).toContain("titaandioxide");
      expect(e.hint).toContain("leaflet");
      expect(e.hint).toContain("pharmacist");
    }
  });

  test("synonyms, plurals and E numbers", async () => {
    const same: Record<string, readonly string[]> = {
      pinda: ["pinda's", "peanuts", "Peanut"],
      ei: ["eieren", "eggs"],
      sulfiet: ["sulphite", "sulphites", "E223"],
      azokleurstoffen: ["azokleurstof", "E 102"],
      ricinusolie: ["castor oil", "wonderolie"],
      lanoline: ["wool fat", "wolvet"],
      soja: ["soybean oil", "soya"],
      lactose: ["lactose monohydraat"],
      parabenen: ["methylparaben", "E218"],
      gelatine: ["varkensgelatine", "E441"],
      glucose: ["dextrose"],
      titaandioxide: ["titaniumdioxide", "titanium dioxide", "E171", "E 171"],
      sorbitol: ["E420"],
    };
    for (const [term, others] of Object.entries(same)) {
      const own = await calledWithout(term);
      for (const other of others) expect([other, await calledWithout(other)]).toEqual([other, own]);
    }
  });
});
