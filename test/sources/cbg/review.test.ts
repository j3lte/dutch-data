/** One test per finding of the review of the source; the allergen findings are in without.test.ts. */
import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Ref } from "effect";
import { TestClock } from "effect/testing";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { askedNumber } from "../../../src/sources/cbg/numbers.ts";
import { drive, testSession, type Route, type TestServices } from "../../support/effect.ts";
import { BODY, call, callE, file, FIXTURE, route, row, shared, type Obj } from "./helpers.ts";

const PAGE = "https://www.geneesmiddeleninformatiebank.nl/nl/";
let n = 700_000;
function product(name: string, values: Record<string, string> = {}): string {
  n++;
  return row({ REGISTRATIENUMMER: String(n), SOORT: "RVG ", PRODUCTNAAM: name, INSCHRIJVINGSDATUM: "2001/01/01", WERKZAMESTOFFEN: "PROEFSTOF", HULPSTOFFEN: "GEEN HULPSTOFFEN", AFLEVERSTATUS: "Uitsluitend recept", PRODUCTDETAIL_LINK: `${PAGE}rvg${n}`, ...values });
}

const EXTRA = [
  product("Proefdrank 1 mg/ml, drank"),
  product("Proefdrank 7,5 mg/ml oplossing voor injectie"),
  product("Proefpil 0,100 mg tabletten"),
  product("Proefpil 1,0 mg tabletten"),
  product("Proefpil 25000 IE capsules"),
  product("Proefspray 100 microgram/dosis neusspray"),
  product("Proefpleister 25 µg/uur"),
  product("Proefcombi 500 mg/125 mg tabletten"),
  product("Proefmix 2,5 mg tabletten"),
  product("Proefmix 2,5 mg/ml injectie"),
  product("Proefkorrels", { SOORT: "RVH ", PRODUCTDETAIL_LINK: `${PAGE}rvh700011` }),
  product("Proefsinds", { AANVULLENDEMONITORING: "" }),
];
const s = shared({ body: file(EXTRA) });
afterAll(() => s.dispose());

const list = (r: Obj) => r.registraties as Obj[];
const names = (r: Obj) => (r.rows as Obj[]).map((x) => x.naam);
const medicine = (middel: string) => s.call("cbg_medicine", { middel });

describe("a strength matches the same amount only (7, 14)", () => {
  test.each(["Proefdrank 1 mg", "Proefdrank 7,5 mg", "Proefspray 100 microgram", "Proefpleister 25 microgram", "Proefpil 0,2 mg", "Proefpil 25 g"])("%s: not found under that name, the strengths there are listed", async (middel) => {
    const r = await medicine(middel);
    expect(r).toMatchObject({ gevonden: false, totaal: 0 });
    expect(r.melding).toContain("was not found under that name");
    expect(r.melding).not.toContain("withdrawn");
    const candidates = r.kandidaten as Obj[];
    expect(candidates.length).toBeGreaterThan(0);
    for (const c of candidates) expect(c.sterkte).toBeString();
  });

  test("the candidates carry their own strength", async () => {
    expect((await medicine("Proefdrank 1 mg")).kandidaten).toMatchObject([{ sterkte: "1 mg/ml" }, { sterkte: "7,5 mg/ml" }]);
  });

  test.each([
    ["Proefdrank 1 mg/ml", "Proefdrank 1 mg/ml, drank"],
    ["Proefdrank 1 mg per ml", "Proefdrank 1 mg/ml, drank"],
    ["Proefpil 0,1 mg", "Proefpil 0,100 mg tabletten"],
    ["Proefpil .1 mg", "Proefpil 0,100 mg tabletten"],
    ["Proefpil 1 mg", "Proefpil 1,0 mg tabletten"],
    ["Proefpil 25.000 IE", "Proefpil 25000 IE capsules"],
    ["Proefpleister 25 mcg/uur", "Proefpleister 25 µg/uur"],
    ["Proefcombi 500 mg", "Proefcombi 500 mg/125 mg tabletten"],
    ["Proefmix 2,5 mg", "Proefmix 2,5 mg tabletten"],
  ])("%s is %s", async (middel, naam) => {
    const r = await medicine(middel);
    expect(list(r).map((x) => x.naam)).toEqual([naam]);
  });

  test("cbg_search tekst does not list a concentration for an amount", async () => {
    expect(names(await s.call("cbg_search", { tekst: "proefmix 2,5 mg" }))).toEqual(["Proefmix 2,5 mg tabletten"]);
    expect(names(await s.call("cbg_search", { tekst: "proefmix 2,5 mg/ml" }))).toEqual(["Proefmix 2,5 mg/ml injectie"]);
  });
});

describe("numbers (12, 13)", () => {
  test("every number of the file finds its own row", async () => {
    const numbers = FIXTURE.trimEnd().split("\n").slice(1).map((l) => l.split("|")[0] as string);
    for (const nummer of numbers) {
      const r = await medicine(nummer);
      expect([nummer, list(r).map((x) => x.nummer).includes(nummer)]).toEqual([nummer, true]);
    }
  });

  test.each(["RVG-01364", "RVG:01364", "RVG 01364.", "RVG no. 01364", "RVG nummer 01364", "rvg-nr: 01364", "H01364", `${PAGE.replace("/nl/", "/en/")}rvg01364`, `${PAGE}rvg01364#tab`, `${PAGE}rvg01364/`])("%s", async (middel) => {
    expect(list(await medicine(middel)).map((x) => x.nummer)).toEqual(["01364"]);
  });

  test("a parallel import written with one slash, an EU number with a slash at the end", async () => {
    expect(list(await medicine("RVG 126327/01364")).map((x) => x.nummer)).toEqual(["126327//01364"]);
    expect((await medicine("EU/1/17/1251/")).totaal).toBe(4);
    expect(askedNumber("EU/1/17/1249/005-008")).toMatchObject({ kind: "eu", part: 5, to: 8 });
  });

  test("digits that cannot be read as a number are not called withdrawn", async () => {
    for (const middel of ["RVG 01364 tabletten", "EU/1/17"]) {
      const r = await medicine(middel);
      expect(r.gevonden).toBe(false);
      expect(r.melding).toContain("could not be read as a registration number");
      expect(r.melding).not.toContain("withdrawn");
    }
  });
});

const DAY = 86_400_000;
/** A second download two days later: the search for one row that only the first file has. */
async function refresh(first: string, second: Route) {
  let next: Route = route({ body: first });
  const t = testSession({ route: (url, c) => next(url, c), clock: "test" });
  const look = Effect.gen(function* () {
    const notes = yield* Ref.make<StaleNote[]>([]);
    const r = yield* drive(callE("cbg_search", { tekst: "proefkorrels" })).pipe(Effect.provideService(StaleNotes, notes));
    return { totaal: r.totaal, stale: yield* Ref.get(notes) };
  });
  try {
    await t.run(look);
    await t.run(TestClock.adjust(2 * DAY) as Effect.Effect<void, never, TestServices>);
    next = second;
    return await t.run(look);
  } finally {
    await t.dispose();
  }
}

describe("a body that is not the whole register (15, 17)", () => {
  const extra = Array.from({ length: 3_000 }, (_, i) => product(`Proefvulling ${i}`));
  const big = file([...EXTRA, ...extra]);

  test("more than a tenth fewer rows than the stored file is refused", async () => {
    const r = await refresh(big, route({ etag: '"b"', body: BODY }));
    expect(r).toMatchObject({ totaal: 1, stale: [expect.anything()] });
  });

  test("less than the Content-Length the server gave is refused; a compressed length is not compared", async () => {
    const answer = (headers: Record<string, string>): Route => () => new Response(BODY, { headers: { etag: '"c"', ...headers } });
    const long = String(Buffer.byteLength(BODY) + 100);
    expect((await refresh(file(EXTRA), answer({ "content-length": long }))).totaal).toBe(1);
    expect((await refresh(file(EXTRA), answer({ "content-length": long, "content-encoding": "gzip" }))).totaal).toBe(0);
  });

  test("over the size limit is refused", async () => {
    const huge = `${BODY}${"x".repeat(49 * 1024 * 1024)}\n`;
    expect((await refresh(file(EXTRA), route({ etag: '"d"', body: huge }))).totaal).toBe(1);
  });
});

describe("what a row says (16, 28)", () => {
  test("a homeopathic product is marked in lists, records and candidates", async () => {
    const r = await s.call("cbg_search", { tekst: "proefkorrels" });
    expect((r.rows as Obj[])[0]).toMatchObject({ homeopathisch: true });
    expect(list(await medicine("proefkorrels"))[0]).toMatchObject({ homeopathisch: true });
    expect((await s.call("cbg_search", { tekst: "proefdrank" })).rows).not.toContainEqual(expect.objectContaining({ homeopathisch: expect.anything() }));
  });

  test("an unknown monitoring value is unknown, never 'no'", async () => {
    expect(list(await medicine("Proefsinds"))[0]).toMatchObject({ extraMonitoring: null });
    expect((await s.call("cbg_search", { tekst: "proefsinds", extraMonitoring: false })).totaal).toBe(0);
  });
});

describe("questions that cannot be answered are refused (20-23, 25)", () => {
  test.each([
    ["toonOnduidelijk without zonder", { toonOnduidelijk: true }, "zonder"],
    ["a text with no usable word", { tekst: "%" }, "tekst"],
    ["an impossible date", { sinds: "2026-13-45" }, "2026-13-45"],
    ["an impossible day", { sinds: "2026-02-30" }, "2026-02-30"],
  ])("%s", async (_name, input, said) => {
    const e = await s.fails("cbg_search", input);
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toContain(said);
  });

  test("a substance word found only inside names says which", async () => {
    const r = await s.call("cbg_search", { stof: ["semide"] });
    expect(r.totaal).toBe(0);
    expect(r.melding).toContain("FUROSEMIDE");
  });
});

describe("with and without (24, 26, 19, 17)", () => {
  const known = { WERKZAMESTOFFEN: "PARACETAMOL" };
  const rows = [
    product("Koppelrij beide", { ...known, HULPSTOFFEN: "LACTOSE 1-WATER#TARWEZETMEEL" }),
    product("Koppelrij een", { ...known, HULPSTOFFEN: "LACTOSE 1-WATER" }),
    product("Koppelrij stof", { WERKZAMESTOFFEN: "LACTOSE 1-WATER#TARWEZETMEEL" }),
    product("Koppelrij veel", { ...known, HULPSTOFFEN: Array.from({ length: 20 }, (_, i) => `NIEUWE NAAM ${i}`).join("#") }),
  ];
  const find = (input: Obj) => call("cbg_search", { tekst: "koppelrij", ...input }, { body: file(rows) });

  test("two bevat terms mean both, and the active substances count", async () => {
    expect(names(await find({ bevat: ["lactose", "gluten"] }))).toEqual(["Koppelrij beide", "Koppelrij stof"]);
  });

  test("more unclear names than are listed: the total is said", async () => {
    const r = await find({ zonder: ["gluten"] });
    const unclear = (r.zonder as Obj).onduidelijk as { ingredienten: Obj[]; namenTotaal: number };
    expect(unclear.ingredienten).toHaveLength(15);
    expect(unclear.namenTotaal).toBe(20);
  });

  test("saccharine is its own ingredient", async () => {
    const r = await find({ zonder: ["saccharine"] });
    expect((r.zonder as Obj).gelezenAls).toBeUndefined();
  });
});

describe("availability (27)", () => {
  test.each([
    ["cbg_search", { tekst: "proefdrank" }],
    ["cbg_medicine", { middel: "Proefdrank 1 mg" }],
    ["cbg_medicine", { middel: "bestaatniet" }],
  ])("%s %j says registered is not for sale", async (tool, input) => {
    expect((await s.call(tool, input)).letOp).toContain("not that it is for sale or reimbursed");
  });
});
