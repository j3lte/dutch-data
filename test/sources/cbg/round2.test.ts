/** The second review: how names and strengths are read, what an answer says, and how a refused file is remembered. */
import { describe, expect, test } from "bun:test";
import { Effect, Ref } from "effect";
import { TestClock } from "effect/testing";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { match } from "../../../src/sources/cbg/excipients.ts";
import { looksLikeNumber } from "../../../src/sources/cbg/numbers.ts";
import { strengthOf, words } from "../../../src/sources/cbg/words.ts";
import { drive, testSession, type TestServices } from "../../support/effect.ts";
import { BODY, call, callE, fails, file, route, row, type Fake, type Obj } from "./helpers.ts";

const DAY = 86_400_000;

const product = (nummer: string, naam: string, more: Record<string, string> = {}) =>
  row({ REGISTRATIENUMMER: nummer, SOORT: "RVG ", PRODUCTNAAM: naam, WERKZAMESTOFFEN: "TESTSTOF", PRODUCTDETAIL_LINK: `https://www.geneesmiddeleninformatiebank.nl/nl/rvg${nummer}`, ...more });

const STRENGTHS = {
  body: file([
    product("700001", "Acetest 1 mg, tabletten"),
    product("700002", "Lantest 100 eenheden/ml, oplossing"),
    product("700003", "Vitamine B12 Test 500 microgram/ml"),
    product("700004", "Vitamine C Test 500 mg/ml"),
    product("700005", "Sucratest 1 gram, granulaat"),
    product("700006", "Aaa Zetmiddel 5 mg"),
    product("700007", "Zetmiddel 10 mg"),
  ]),
};

const numbers = (list: unknown) => (list as Obj[] | undefined)?.map((x) => x.nummer);
const medicine = (middel: string) => call("cbg_medicine", { middel }, STRENGTHS);

describe("finding 9: a percentage is not an amount in mg", () => {
  test("1% does not give the 1 mg tablets", async () => {
    for (const asked of ["Acetest 1%", "Acetest 1 %", "Acetest 1 procent"]) {
      const r = await medicine(asked);
      expect([asked, r.gevonden, numbers(r.kandidaten)]).toEqual([asked, false, ["700001"]]);
    }
    expect((await call("cbg_search", { tekst: "acetest 1%" }, STRENGTHS)).totaal).toBe(0);
    await fails("cbg_search", { tekst: "%" }, STRENGTHS);
    expect((await fails("cbg_search", { tekst: "%" }, STRENGTHS))._tag).toBe("ToolInputError");
  });
});

describe("finding 21: the units of a strength", () => {
  test("IE, IU, I.E., E and eenheden are one unit; gram is g", () => {
    for (const s of ["100 IE/ml", "100 IU/ml", "100 I.E./ml", "100 E/ml", "100 eenheden/ml", "100IE/ml"]) expect([s, words(s)]).toEqual([s, ["100", "ie", "per", "ml"]]);
    expect(words("1 gram")).toEqual(words("1 g"));
    expect(words("5 milligram")).toEqual(words("5 mg"));
    expect(words("Vitamine D3 E")).toEqual(["vitamine", "d3", "e"]);
    expect(words("E 171")).toEqual(["e171"]);
  });

  test("a strength asked in one spelling finds the other", async () => {
    for (const asked of ["Lantest 100 IE/ml", "Lantest 100 E/ml", "Lantest 100 IU/ml"]) expect([asked, numbers((await medicine(asked)).registraties)]).toEqual([asked, ["700002"]]);
    expect(numbers((await medicine("Sucratest 1 g")).registraties)).toEqual(["700005"]);
  });

  test("the strength is shown as the name writes it", () => {
    expect(strengthOf("Sitagliptine/Metformine 50 mg/1 000 mg")).toBe("50 mg/1 000 mg");
    expect(strengthOf("Test 1 000 000 IE, poeder")).toBe("1 000 000 IE");
    expect(strengthOf("D-test 2.400 I.E./ml")).toBe("2.400 I.E./ml");
    expect(strengthOf("Test 2.000 IU")).toBe("2.000 IU");
    expect(strengthOf("Sucratest 1 gram")).toBe("1 gram");
    expect(strengthOf("Test 3 grote tabletten")).toBeNull();
    expect(words("1 000 mg")).toEqual(["1000", "mg"]);
  });
});

describe("finding 22: a name with a digit stays part of the name", () => {
  test("another strength of B12 offers B12 only", async () => {
    expect(numbers((await medicine("Vitamine B12 Test 1000 mcg/ml")).kandidaten)).toEqual(["700003"]);
  });
});

describe("lookup", () => {
  test("candidates are the names that start with the words", async () => {
    expect(numbers((await medicine("zetmiddel 20 mg")).kandidaten)).toEqual(["700007"]);
  });

  test("finding 23: RVH asked where the register has RVG is pointed out", async () => {
    const r = await medicine("RVH 700001");
    expect(numbers(r.registraties)).toEqual(["700001"]);
    expect(r.melding).toContain("RVG 700001, not RVH");
    expect((await medicine("RVG 700001")).melding).toBeUndefined();
    expect((await medicine("700001")).melding).toBeUndefined();
  });

  test("finding 20: an EU number without separators is a number", () => {
    expect(looksLikeNumber("EU1171251")).toBe(true);
    expect(looksLikeNumber("eucerin 5")).toBe(false);
  });

  test("a full record says null when the file says neither yes nor no to monitoring", async () => {
    expect(((await medicine("700001")).registraties as Obj[])[0]).toMatchObject({ extraMonitoring: null });
  });

  test("free text: a short word matches whole words only, an empty one nothing", () => {
    expect([...match("zin", ["ZINK", "ZIN X"]).ids]).toEqual([1]);
    expect([...match("!!", ["--", "ABC"]).ids]).toEqual([]);
  });
});

describe("what a search says about its excipient terms", () => {
  const part = async (input: Obj, key: "bevat" | "zonder") => (await call("cbg_search", input))[key] as Obj;

  test("suiker leaves lactose out, and says so", async () => {
    expect((await part({ zonder: ["suiker"] }, "zonder")).melding).toContain("suiker leaves lactose (milk sugar) out");
    expect((await part({ zonder: ["gluten"] }, "zonder")).melding).not.toContain("lactose");
  });

  test("finding 2: glucose counts lactose, and says so", async () => {
    expect((await part({ zonder: ["glucose"] }, "zonder")).melding).toContain("lactose counts as glucose");
    expect((await part({ bevat: ["glucose"] }, "bevat")).melding).toContain("lactose counts as glucose");
  });

  test("finding 26: gelatine of one animal says that the animal is not always given", async () => {
    for (const key of ["bevat", "zonder"] as const) expect((await part({ [key]: ["varkensgelatine"] }, key)).melding).toContain("does not always give the animal");
    expect((await part({ bevat: ["gelatine"] }, "bevat")).melding).toBeUndefined();
  });

  test("a term read as another word is named", async () => {
    expect((await part({ zonder: ["E102"] }, "zonder")).gelezenAls).toEqual(["E102 = azokleurstoffen"]);
    expect((await part({ zonder: ["gluten"] }, "zonder")).gelezenAls).toBeUndefined();
  });
});

describe("findings 10 and 28: a refused file", () => {
  const ADDED = product("777777", "Nieuwmiddel 1 mg");
  const extra = (n: number) => Array.from({ length: n }, (_, i) => product(String(600_000 + i), `Yyextra ${i}`));
  const rows = BODY.trimEnd().split("\n").length - 1;

  const lookUp = Effect.gen(function* () {
    const notes = yield* Ref.make<StaleNote[]>([]);
    const r = yield* drive(callE("cbg_search", { tekst: "nieuwmiddel" })).pipe(Effect.provideService(StaleNotes, notes));
    return { totaal: r.totaal, stale: (yield* Ref.get(notes)).map((n) => JSON.stringify(n)).join() };
  });

  /** The stored file holds `ADDED` and more rows than the ones offered later. */
  async function after(first: Fake, run: (s: { fake: Fake; look: () => Promise<{ totaal: unknown; stale: string }>; later: (ms: number) => Promise<void>; calls: () => number }) => Promise<void>) {
    const fake: Fake = { ...first };
    const s = testSession({ route: route(fake), clock: "test" });
    try {
      await run({
        fake,
        look: () => s.run(lookUp),
        later: (ms) => s.run(TestClock.adjust(ms) as Effect.Effect<void, never, TestServices>),
        calls: () => s.world.calls.length,
      });
    } finally {
      await s.dispose();
    }
  }

  const BIG: Fake = { etag: '"big"', body: file([ADDED, ...extra(Math.ceil(rows * 0.2))]) };

  test("is not downloaded again for a day, and the answer keeps saying why it is old", async () => {
    await after(BIG, async ({ fake, look, later, calls }) => {
      await look();
      await later(2 * DAY);
      Object.assign(fake, { etag: '"small"', body: BODY });
      for (let i = 0; i < 4; i++) expect((await look()).stale).toContain("far fewer");
      await later(DAY - 60_000);
      expect((await look()).totaal).toBe(1);
      expect(calls()).toBe(2);
    });
  });

  test("is accepted when the same file is offered again a day later", async () => {
    await after(BIG, async ({ fake, look, later, calls }) => {
      await look();
      await later(2 * DAY);
      Object.assign(fake, { etag: '"small"', body: BODY });
      await look();
      await later(DAY + 60_000);
      expect(await look()).toEqual({ totaal: 0, stale: "" });
      expect(calls()).toBe(3);
    });
  });

  test("is refused again when the file a day later is another one", async () => {
    await after(BIG, async ({ fake, look, later, calls }) => {
      await look();
      await later(2 * DAY);
      Object.assign(fake, { etag: '"small"', body: BODY });
      await look();
      await later(DAY + 60_000);
      fake.etag = '"other"';
      expect(await look()).toMatchObject({ totaal: 1 });
      await look();
      expect(calls()).toBe(3);
    });
  });

  test("without an ETag the row count says whether it is the same file", async () => {
    await after({ ...BIG, etag: "" }, async ({ fake, look, later }) => {
      await look();
      await later(2 * DAY);
      fake.body = BODY;
      await look();
      await later(DAY + 60_000);
      fake.body = file([product("666666", "Nogeen 1 mg")]);
      expect((await look()).totaal).toBe(1);
      await later(DAY + 60_000);
      expect((await look()).totaal).toBe(0);
    });
  });

  test.each([
    ["an HTML page", "<html>storing</html>\n"],
    ["a file cut off", BODY.slice(0, -30)],
  ])("%s is never accepted, however often it is offered", async (_name, body) => {
    await after(BIG, async ({ fake, look, later, calls }) => {
      await look();
      Object.assign(fake, { etag: '"bad"', body });
      for (let day = 0; day < 3; day++) {
        await later(DAY + 60_000);
        expect((await look()).totaal).toBe(1);
        await look();
      }
      expect(calls()).toBe(4);
    });
  });

  test("a smaller file is not taken for the second offer of a broken one with its ETag", async () => {
    await after(BIG, async ({ fake, look, later }) => {
      await look();
      await later(2 * DAY);
      Object.assign(fake, { etag: '"x"', body: "<html>storing</html>\n" });
      await look();
      await later(DAY + 60_000);
      fake.body = BODY;
      expect((await look()).totaal).toBe(1);
    });
  });

  test("with nothing stored, the next call of that day fails without a download", async () => {
    await after({ body: "<html>storing</html>\n" }, async ({ look, calls }) => {
      await expect(look()).rejects.toThrow(/not the register file/);
      await expect(look()).rejects.toThrow(/not the register file/);
      expect(calls()).toBe(1);
    });
  });

  test.each([
    [0.08, 0],
    [0.15, 1],
  ])("a file with a share of %d fewer rows: nieuwmiddel found %d times", async (share, totaal) => {
    await after({ etag: '"big"', body: file([ADDED, ...extra(Math.round(rows / (1 - share)) - rows)]) }, async ({ fake, look, later }) => {
      await look();
      await later(2 * DAY);
      Object.assign(fake, { etag: '"small"', body: BODY });
      expect((await look()).totaal).toBe(totaal);
    });
  });
});

describe("a stored row of another version", () => {
  test("does not answer, even while it is fresh", async () => {
    const s = testSession({ route: route(), clock: "test" });
    const spoil = Effect.gen(function* () {
      yield* (yield* CacheStore).put("cbg", { key: "register:v2", body: JSON.stringify({ v: 1 }), fetchedAt: 0, freshUntil: Number.MAX_SAFE_INTEGER, staleUntil: Number.MAX_SAFE_INTEGER });
    });
    try {
      await s.run(spoil as Effect.Effect<void, never, TestServices>);
      expect((await s.run(callE("cbg_search", { tekst: "ozempic" }))).totaal).toBeGreaterThan(0);
    } finally {
      await s.dispose();
    }
  });
});
