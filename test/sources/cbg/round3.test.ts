/** The third review: strengths, capsule shells, gelatine of an animal, and what is remembered of a refused file. */
import { describe, expect, test } from "bun:test";
import { Effect, Ref } from "effect";
import { TestClock } from "effect/testing";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { strengthOf, words } from "../../../src/sources/cbg/words.ts";
import { drive, testSession, type TestServices } from "../../support/effect.ts";
import { BODY, call, callE, file, route, row, type Fake, type Obj } from "./helpers.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const product = (nummer: string, naam: string, more: Record<string, string> = {}) =>
  row({ REGISTRATIENUMMER: nummer, SOORT: "RVG ", PRODUCTNAAM: naam, WERKZAMESTOFFEN: "PARACETAMOL", PRODUCTDETAIL_LINK: `https://www.geneesmiddeleninformatiebank.nl/nl/rvg${nummer}`, ...more });

const numbers = (list: unknown) => (list as Obj[] | undefined)?.map((x) => x.nummer);

describe("finding 4: a thousand is not cut off", () => {
  test("one digit apart, and a comma before IE or IU", () => {
    expect(words("Darzalex 1 800 mg")).toEqual(["darzalex", "1800", "mg"]);
    expect(words("Eporatio 20,000 IU/ml")).toEqual(["eporatio", "20000", "ie", "per", "ml"]);
    expect(words("Mixtard 30 100 IE")).toEqual(["mixtard", "30", "100", "ie"]);
    expect(words("Test 1,000 mg")).toEqual(["test", "1", "mg"]);
    expect(strengthOf("Darzalex 1 800 mg oplossing")).toBe("1 800 mg");
    expect(strengthOf("Mixtard 30 100 IE/ml")).toBe("100 IE/ml");
    expect(strengthOf("Eporatio 20,000 IU/ml")).toBe("20,000 IU/ml");
  });

  test("the lookup follows", async () => {
    const fake = { body: file([product("700001", "Testalex 1 800 mg"), product("700002", "Testratio 20,000 IU/ml")]) };
    expect((await call("cbg_medicine", { middel: "Testalex 800 mg" }, fake)).gevonden).toBe(false);
    expect((await call("cbg_medicine", { middel: "Testratio 20 IE/ml" }, fake)).gevonden).toBe(false);
    expect(numbers((await call("cbg_medicine", { middel: "Testratio 20000 IE/ml" }, fake)).registraties)).toEqual(["700002"]);
  });
});

describe("finding 5: every spelling of a unit", () => {
  test("internationale eenheden, i.u. and U are IE", () => {
    for (const s of ["100 internationale eenheden/ml", "100 internationale eenheid/ml", "100 i.u./ml", "100 I.U./ml", "100U/ml", "100 U/ml"]) expect([s, words(s)]).toEqual([s, ["100", "ie", "per", "ml"]]);
    // "u" after a slash is an hour
    expect(words("25 microgram/24 u")).toEqual(["25", "microgram", "per", "24", "u"]);
    expect(words("1 mg/24u")).toEqual(["1", "mg", "per", "24", "u"]);
    expect(words("5 micrograms")).toEqual(words("5 microgram"));
    expect(words("40 MBq")).toEqual(["40", "mbq"]);
  });
});

describe("finding 6: a strength is shown whole", () => {
  test.each([
    ["Calci-Test D3 500 mg/800 I.E. kauwtabletten", "500 mg/800 I.E."],
    ["Zimtest 114 micrograms/46 micrograms/136 micrograms", "114 micrograms/46 micrograms/136 micrograms"],
    ["Test 10 mg/2,5 mg/5 mg", "10 mg/2,5 mg/5 mg"],
    ["Test 100 internationale eenheden/ml", "100 internationale eenheden/ml"],
    ["Test 100 i.u./ml", "100 i.u./ml"],
    ["Test 100U/ml", "100U/ml"],
    ["Test 40 GBq", "40 GBq"],
    ["Test 370 MBq/ml", "370 MBq/ml"],
    ["Test 500 kBq", "500 kBq"],
    ["Test 12 500 IE", "12 500 IE"],
    ["Test 125 mg, tabletten 100/25 mg", "125 mg + 100/25 mg"],
    ["Test 1 miljoen IE, poeder", "1 miljoen IE"],
    ["Test 2 miljoen internationale eenheden", "2 miljoen internationale eenheden"],
    ["Test 8 microliter/ml", "8 microliter/ml"],
    ["Test 40 microgam", "40 microgam"],
  ])("%s", (name, strength) => {
    expect(strengthOf(name)).toBe(strength);
  });
});

describe("finding 11: a capsule without a listed shell", () => {
  const CAPSULES = {
    body: file([
      product("700011", "Testcaps kaal", { FARMACEUTISCHEVORM: "Capsule, hard", HULPSTOFFEN: "LACTOSE 1-WATER" }),
      product("700012", "Testcaps plant", { FARMACEUTISCHEVORM: "Capsule, hard", HULPSTOFFEN: "HYPROMELLOSE (E 464)" }),
      product("700013", "Testcaps tablet", { FARMACEUTISCHEVORM: "Tablet", HULPSTOFFEN: "LACTOSE 1-WATER" }),
    ]),
  };

  test.each(["gelatine", "varkensgelatine", "rundergelatine"])("is unclear for %s", async (term) => {
    const without = await call("cbg_search", { tekst: "testcaps", zonder: [term] }, CAPSULES);
    expect(numbers(without.rows)).toEqual(["700012", "700013"]);
    expect(((without.zonder as Obj).onduidelijk as Obj).ingredienten).toEqual([{ naam: "capsule shell", aantal: 1, reden: "the capsule shell is not listed" }]);
    const having = await call("cbg_search", { tekst: "testcaps", bevat: [term] }, CAPSULES);
    expect(((having.bevat as Obj).misschienOok as Obj).aantal).toBe(1);
  });

  test("says nothing about other ingredients", async () => {
    expect(numbers((await call("cbg_search", { tekst: "testcaps", zonder: ["gluten"] }, CAPSULES)).rows)).toContain("700011");
  });
});

describe("finding 12: only gelatine is judged", () => {
  test.each(["varkensgelatine", "rundergelatine"])("%s says so", async (term) => {
    for (const key of ["bevat", "zonder"] as const) expect(((await call("cbg_search", { [key]: [term] }))[key] as Obj).melding).toContain("Only gelatine is judged, not other material from pigs or cattle.");
  });
});

const ADDED = product("777777", "Nieuwmiddel 1 mg");
const extra = (n: number) => Array.from({ length: n }, (_, i) => product(String(600_000 + i), `Yyextra ${i}`));
const ROWS = BODY.trimEnd().split("\n").length - 1;
const BIG: Fake = { etag: '"big"', body: file([ADDED, ...extra(Math.ceil(ROWS * 0.25))]) };
const HTML = "<html>storing</html>\n";

const lookUp = Effect.gen(function* () {
  const notes = yield* Ref.make<StaleNote[]>([]);
  const r = yield* drive(callE("cbg_search", { tekst: "nieuwmiddel" })).pipe(Effect.provideService(StaleNotes, notes));
  return { totaal: r.totaal, stale: (yield* Ref.get(notes)).length };
});

interface Session {
  fake: Fake;
  look: () => Promise<{ totaal: unknown; stale: number }>;
  later: (ms: number) => Promise<void>;
  calls: () => number;
  etags: () => (string | undefined)[];
  put: (key: string, body: string) => Promise<void>;
}

async function session(first: Fake, run: (s: Session) => Promise<void>) {
  const fake: Fake = { ...first };
  const s = testSession({ route: route(fake), clock: "test" });
  try {
    await run({
      fake,
      look: () => s.run(lookUp),
      later: (ms) => s.run(TestClock.adjust(ms) as Effect.Effect<void, never, TestServices>),
      calls: () => s.world.calls.length,
      etags: () => s.world.calls.map((c) => c.headers["if-none-match"]),
      put: (key, body) =>
        s.run(
          Effect.gen(function* () {
            yield* (yield* CacheStore).put("cbg", { key, body, fetchedAt: Date.now(), freshUntil: 0, staleUntil: Number.MAX_SAFE_INTEGER });
          }) as Effect.Effect<void, never, TestServices>,
        ),
    });
  } finally {
    await s.dispose();
  }
}

describe("finding 1: one ETag, two row counts", () => {
  test("a second, differently cut file is refused", async () => {
    await session(BIG, async ({ fake, look, later }) => {
      await look();
      await later(2 * DAY);
      Object.assign(fake, { etag: '"b"', body: BODY });
      await look();
      await later(DAY + MINUTE);
      fake.body = file().replace(/\n[^\n]*\n$/, "\n");
      expect(await look()).toEqual({ totaal: 1, stale: 1 });
    });
  });

  test("a smaller file accepted the second time is stored without its ETag", async () => {
    await session(BIG, async ({ fake, look, later, etags }) => {
      await look();
      await later(2 * DAY);
      Object.assign(fake, { etag: '"b"', body: BODY });
      await look();
      await later(DAY + MINUTE);
      expect(await look()).toEqual({ totaal: 0, stale: 0 });
      await later(DAY + MINUTE);
      fake.body = file([ADDED]);
      expect(await look()).toEqual({ totaal: 1, stale: 0 });
      expect(etags().at(-1)).toBeUndefined();
    });
  });
});

describe("findings 2 and 14: how long a refusal lasts", () => {
  test.each([
    ["an HTML page", { body: HTML }],
    ["a body that breaks off", { breaks: true }],
  ] as [string, Fake][])("nothing stored, %s: ten minutes", async (_name, bad) => {
    await session(bad, async ({ fake, look, later, calls }) => {
      await expect(look()).rejects.toThrow();
      await later(9 * MINUTE);
      await expect(look()).rejects.toThrow(/not downloaded again yet/);
      expect(calls()).toBe(1);
      Object.assign(fake, { body: BODY, breaks: false });
      await later(2 * MINUTE);
      expect((await look()).totaal).toBe(0);
    });
  });

  test("stored rows that expire within the day do not hold the good file back", async () => {
    await session(BIG, async ({ fake, look, later }) => {
      await look();
      await later(30 * DAY - 2 * HOUR);
      Object.assign(fake, { etag: '"bad"', body: HTML });
      expect((await look()).stale).toBe(1);
      await later(4 * HOUR);
      Object.assign(fake, { etag: '"good"', body: BODY });
      expect(await look()).toEqual({ totaal: 0, stale: 0 });
    });
  });

  test("rows of another version are not stored rows", async () => {
    await session({ body: HTML }, async ({ fake, look, later, put }) => {
      await put("register:v2", JSON.stringify({ v: 1 }));
      await expect(look()).rejects.toThrow();
      await later(11 * MINUTE);
      fake.body = BODY;
      expect((await look()).totaal).toBe(0);
    });
  });

  test("a body that breaks off over stored rows is asked again after ten minutes, not before", async () => {
    await session(BIG, async ({ fake, look, later, calls }) => {
      await look();
      await later(2 * DAY);
      Object.assign(fake, { etag: '"b"', breaks: true });
      for (let i = 0; i < 4; i++) expect(await look()).toEqual({ totaal: 1, stale: 1 });
      expect(calls()).toBe(2);
      await later(11 * MINUTE);
      await look();
      expect(calls()).toBe(3);
    });
  });

  test("a break does not forget the smaller file that was refused", async () => {
    await session(BIG, async ({ fake, look, later }) => {
      await look();
      await later(2 * DAY);
      Object.assign(fake, { etag: '"b"', body: BODY });
      await look();
      await later(DAY + MINUTE);
      fake.breaks = true;
      await look();
      await later(11 * MINUTE);
      fake.breaks = false;
      expect(await look()).toEqual({ totaal: 0, stale: 0 });
    });
  });
});

describe("finding 13: a damaged note of a refusal", () => {
  test.each(["{", "null", '"x"'])("%s is no refusal", async (body) => {
    await session({}, async ({ look, put }) => {
      await put("refused:v1", body);
      expect((await look()).totaal).toBe(0);
    });
  });
});
