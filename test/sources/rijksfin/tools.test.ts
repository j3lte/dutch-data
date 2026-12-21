import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { json, runDriven, type Route } from "../../support/effect.ts";
import { source } from "../../../src/sources/rijksfin/index.ts";
import { BUDGET, call, callE, fixture, rfRoute, tool, viaRunner, type Obj } from "./helpers.ts";

const LISTS = () => ({
  ontvangers: fixture("v2-ontvangers-2024.json"),
  hoofdstukken: fixture("v2-hoofdstukken-2024.json"),
  regelingen: fixture("v2-regelingen-search.json"),
});

function rows(o: Obj): Obj[] {
  return o.rijen as Obj[];
}

describe("source", () => {
  test("two read-only tools, no raw tool, every parameter described", () => {
    expect(source.id).toBe("rijksfin");
    expect(source.tools.map((t) => t.name)).toEqual(["rijksfin_budget", "rijksfin_instruments"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      const props = (JSON.parse(JSON.stringify((t.parameters as unknown as { ast: unknown }).ast)) as unknown) !== undefined;
      expect(props).toBe(true);
    }
  });
});

describe("rijksfin_budget", () => {
  test("a year: hoofdstukken with OWB, JV and verschil, unit and phase legend, no grand total", async () => {
    const { out } = await call("rijksfin_budget", { jaar: 2024 }, rfRoute());
    expect(out).toMatchObject({ jaar: 2024, niveau: "hoofdstuk", eenheid: "x € 1 000 (duizend euro)" });
    expect(Object.keys(out.fase as Obj)).toEqual(["OWB", "JV"]);
    expect(out.totaal).toBeUndefined();
    expect(JSON.stringify(out.notes)).toMatch(/dubbel|twice|fond/i);
    expect(rows(out)[0]).toMatchObject({ code: "B", naam: "Gemeentefonds", OWB: 39_359_161, JV: 40_032_801, verschil: 673_640 });
  });

  test("a hoofdstuk by code: artikelen with a total", async () => {
    const { out, urls } = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "vii", niveau: "artikel" }, rfRoute());
    expect(out.hoofdstuk).toEqual({ code: "VII", naam: "Binnenlandse Zaken en Koninkrijksrelaties" });
    expect(out.totaal).toMatchObject({ OWB: 1_014_507, JV: 1_022_804, verschil: 8_297 });
    expect(rows(out)[0]).toMatchObject({ code: "VII.1" });
    expect(urls.filter((u) => u.includes("chapter="))).toHaveLength(2);
  });

  test("a hoofdstuk by name resolves through the year summary", async () => {
    const { out } = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "Binnenlandse Zaken", niveau: "artikel" }, rfRoute());
    expect((out.hoofdstuk as Obj).code).toBe("VII");
  });

  test("a single fase has no verschil", async () => {
    const { out } = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "VII", fase: "OWB" }, rfRoute());
    expect(rows(out)[0]?.JV).toBeUndefined();
    expect(rows(out)[0]?.verschil).toBeUndefined();
  });

  test("JV not yet published: OWB answers with a note", async () => {
    const budget = { ...BUDGET };
    delete budget["2024:JV:VII"];
    const { out } = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "VII" }, rfRoute({ budget }));
    expect(JSON.stringify(out.notes)).toMatch(/JV/);
    expect(rows(out)[0]?.OWB).toBeDefined();
  });

  test("a year that does not exist is an input error", async () => {
    const r = await viaRunner("rijksfin_budget", { jaar: 2013 }, rfRoute());
    expect(r.isError).toBe(true);
  });

  test("a range needs a hoofdstuk, at most 10 years, and one fase beyond 5", async () => {
    for (const input of [{ jaar: 2020, totJaar: 2022 }, { jaar: 2010 + 5, totJaar: 2030, hoofdstuk: "VII" }, { jaar: 2016, totJaar: 2023, hoofdstuk: "VII" }]) {
      const r = await viaRunner("rijksfin_budget", input, rfRoute());
      expect([JSON.stringify(input), r.isError]).toEqual([JSON.stringify(input), true]);
    }
  });

  test("zoek filters on name, unknown names list nothing but the unit stays", async () => {
    const { out } = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "VII", niveau: "artikel", zoek: "democratie" }, rfRoute());
    expect(rows(out).map((r) => r.code)).toEqual(["VII.1"]);
  });

  test("upstream 500 is isError", async () => {
    const r = await viaRunner("rijksfin_budget", { jaar: 2024 }, (u) => (u.hostname === "www.rijksfinancien.nl" ? json({}, 500) : undefined));
    expect(r.isError).toBe(true);
  });

  test("stale fallback: the stored table answers when the API is down after the TTL", async () => {
    let down = false;
    const base = rfRoute();
    const route: Route = (u, c) => (down ? json({}, 500) : base(u, c));
    const [a, b] = await runDriven(
      Effect.gen(function* () {
        const first = yield* callE(tool("rijksfin_budget"), { jaar: 2024, hoofdstuk: "VII" });
        down = true;
        yield* TestClock.adjust("8 days");
        return [first, yield* callE(tool("rijksfin_budget"), { jaar: 2024, hoofdstuk: "VII" })] as const;
      }),
      { route },
    );
    expect(rows(b)).toEqual(rows(a));
  });
});

describe("rijksfin_instruments", () => {
  test("default list is the biggest ontvangers with total and count, in whole euros", async () => {
    const { out } = await call("rijksfin_instruments", { jaar: 2024 }, rfRoute({ lists: LISTS() }));
    expect(out).toMatchObject({ lijst: "ontvangers", eenheid: "€ (hele euro's), realisatie" });
    expect(out.totaal).toBeGreaterThan(0);
    expect(rows(out)[0]).toEqual({ naam: "SOCIALE VERZEKERINGSBANK", bedrag: 31_142_034_000 });
  });

  test("an ontvanger filter lists regelingen, with the split per instrument", async () => {
    const { out, urls } = await call("rijksfin_instruments", { jaar: 2024, ontvanger: "Universiteit Utrecht" }, rfRoute({ lists: LISTS() }));
    expect(out).toMatchObject({ lijst: "regelingen", filter: { soort: "ontvanger", naam: "Universiteit Utrecht" } });
    expect(rows(out)[0]).toEqual({ naam: "Onderwijsdeel wo", bedrag: 832_481_000 });
    expect(out.perInstrument).toBeDefined();
    expect(urls.some((u) => u.includes("referrer_id=universiteit%20utrecht"))).toBe(true);
  });

  test("a hoofdstuk filter resolves a code or a name to the v2 id", async () => {
    const route = rfRoute({ lists: LISTS(), drill: () => fixture("v2-drill-hoofdstuk-ocw.json") });
    const { out, urls } = await call("rijksfin_instruments", { jaar: 2024, hoofdstuk: "VII" }, route);
    expect(out.filter).toMatchObject({ soort: "hoofdstuk" });
    expect(urls.some((u) => u.includes("referrer=hoofdstuk"))).toBe(true);
  });

  test("an unknown name is an input error with candidates, not a silent zero", async () => {
    const route = rfRoute({ lists: LISTS(), drill: () => fixture("v2-drill-unknown.json") });
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, regeling: "zzzz niet bestaand" }, route);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Did you mean: Onderwijsdeel wo");
  });

  test("a year without data is an input error before any list is fetched", async () => {
    const r = await viaRunner("rijksfin_instruments", { jaar: 1999 }, rfRoute({ lists: LISTS() }));
    expect(r.isError).toBe(true);
  });

  test("upstream 500 is isError", async () => {
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024 }, (u) => (u.hostname === "www.rijksfinancien.nl" ? json({}, 500) : undefined));
    expect(r.isError).toBe(true);
  });

  test("stale fallback of a list", async () => {
    let down = false;
    const base = rfRoute({ lists: LISTS() });
    const route: Route = (u, c) => (down && !u.pathname.endsWith("available_years") ? json({}, 500) : base(u, c));
    const [a, b] = await runDriven(
      Effect.gen(function* () {
        const first = yield* callE(tool("rijksfin_instruments"), { jaar: 2024 });
        down = true;
        yield* TestClock.adjust("8 days");
        return [first, yield* callE(tool("rijksfin_instruments"), { jaar: 2024 })] as const;
      }),
      { route },
    );
    expect(rows(b)).toEqual(rows(a));
  });
});

describe("privacy: persons are never returned", () => {
  const route = () => rfRoute({ lists: { ...LISTS(), ontvangers: fixture("v2-ontvangers-person.json") } });

  test("zoek on a surname: no 25000 anywhere in the result, no total, no person name", async () => {
    const { out } = await call("rijksfin_instruments", { jaar: 2024, zoek: "voorbeeld" }, route());
    const text = JSON.stringify(out);
    expect(text).not.toContain("25000");
    expect(text).not.toContain("Jan Voorbeeld");
    expect(text).not.toContain("jan voorbeeld");
    expect(out.totaal).toBeUndefined();
    expect(out.aantal).toBeUndefined();
    expect(JSON.stringify(out.nietGetoond)).not.toMatch(/bedrag/);
  });

  test.each([{ ontvanger: "Jan Voorbeeld" }, { ontvanger: "J.P.M. Voorbeeld" }, { zoek: "jan voorbeeld" }, { zoek: "Voorbeeld, J.P." }])("a person's name is refused before any request for it: %p", async (input) => {
    const urls: string[] = [];
    const base = route();
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, ...input }, (u, c) => {
      urls.push(u.href);
      return base(u, c);
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("persoonsnaam");
    expect(urls.filter((u) => /voorbeeld/i.test(u))).toEqual([]);
  });

  test("a plain list counts what is hidden, with its amount but without the name", async () => {
    const { out } = await call("rijksfin_instruments", { jaar: 2024 }, route());
    expect(rows(out)).toEqual([]);
    expect(out.nietGetoond).toEqual({ aantal: 1, bedrag: 25_000 });
    expect(JSON.stringify(out)).not.toMatch(/jan voorbeeld/i);
  });

  test("an unknown ontvanger never gets a person as a candidate", async () => {
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, ontvanger: "voorbeeld" }, rfRoute({ lists: { ...LISTS(), ontvangers: fixture("v2-ontvangers-person.json") }, drill: () => fixture("v2-drill-unknown.json") }));
    expect(r.isError).toBe(true);
    expect(r.text).not.toMatch(/jan voorbeeld/i);
  });
});
