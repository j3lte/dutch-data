import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { json, runDriven, type Route } from "../../support/effect.ts";
import { toWindow } from "../../../src/sources/rijksfin/client.ts";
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
      const schema = Schema.toJsonSchemaDocument(t.parameters).schema as { properties: Record<string, unknown> };
      for (const [name, p] of Object.entries(schema.properties)) expect([t.name, name, JSON.stringify(p).includes('"description"')]).toEqual([t.name, name, true]);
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

  test("artikelen of every hoofdstuk have no total either", async () => {
    const { out } = await call("rijksfin_budget", { jaar: 2024, niveau: "artikel" }, rfRoute());
    expect(out.totaal).toBeUndefined();
    expect(JSON.stringify(out.notes)).toContain("geen totaal");
  });

  test("a hoofdstuk coded differently in one phase: the note names the code there, not an unpublished JV", async () => {
    const recode = (rows: unknown, nr: string) => (rows as Obj[]).map((r) => (r.hoofdstuk_nummer === "VII" ? { ...r, hoofdstuk_nummer: nr } : r));
    const budget = { "2024:OWB:VIIB": recode(BUDGET["2024:OWB:VII"], "VIIB"), "2024:JV:*": BUDGET["2024:JV:*"] };
    const { out } = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "VIIB" }, rfRoute({ budget }));
    const notes = JSON.stringify(out.notes);
    expect(notes).toContain("hoofdstuk VIIB is not in the JV of 2024; that has VII: Binnenlandse Zaken en Koninkrijksrelaties");
    expect(notes).not.toContain("published in May");
  });

  test("an unknown hoofdstuk code is an input error, for one year and for a range", async () => {
    for (const input of [{ jaar: 2024, hoofdstuk: "Q" }, { jaar: 2024, totJaar: 2025, hoofdstuk: "Q" }]) {
      const r = await viaRunner("rijksfin_budget", input, rfRoute());
      expect(r.isError).toBe(true);
      expect(r.text).toContain("X: Defensie");
    }
  });

  test("an unknown hoofdstuk over a range fetches the other whole-year tables of the first year only", async () => {
    const urls: string[] = [];
    const route: Route = (u, c) => {
      urls.push(u.search);
      return rfRoute()(u, c);
    };
    const one = await viaRunner("rijksfin_budget", { jaar: 2024, hoofdstuk: "Q" }, rfRoute());
    const r = await viaRunner("rijksfin_budget", { jaar: 2024, totJaar: 2026, hoofdstuk: "Q" }, route);
    expect(r.text).toBe(one.text);
    // 3 years x 2 phases for the hoofdstuk, then 2024 OWB and JV whole
    expect(urls).toHaveLength(8);
    expect(urls.filter((q) => !q.includes("chapter=")).every((q) => q.includes("year=2024"))).toBe(true);
  });

  test("a hoofdstuk missing in one year of a range still fetches that year's summaries", async () => {
    const { urls } = await call("rijksfin_budget", { jaar: 2024, totJaar: 2025, hoofdstuk: "VII" }, rfRoute());
    expect(urls.filter((u) => !u.includes("chapter=")).map((u) => new URLSearchParams(u.split("?")[1]).get("year"))).toEqual(["2025", "2025"]);
  });

  test("a hoofdstuk by name reads one whole-year table: the first phase that has one", async () => {
    const whole = (urls: string[]) => urls.filter((u) => !u.includes("chapter=")).map((u) => new URLSearchParams(u.split("?")[1]).get("phase"));
    const input = { jaar: 2024, hoofdstuk: "Binnenlandse Zaken" };
    expect(whole((await call("rijksfin_budget", input, rfRoute())).urls)).toEqual(["OWB"]);
    const noOwb = { "2024:JV:*": BUDGET["2024:JV:*"], "2024:JV:VII": BUDGET["2024:JV:VII"] };
    // OWB whole is asked (404) before JV; the missing OWB chapter table asks for it again from the cache
    expect(whole((await call("rijksfin_budget", input, rfRoute({ budget: noOwb }))).urls)).toEqual(["OWB", "JV"]);
  });

  test("an unknown artikel is an input error with the artikelen; niveau hoofdstuk does not go with artikel", async () => {
    const r = await viaRunner("rijksfin_budget", { jaar: 2024, hoofdstuk: "VII", artikel: "99" }, rfRoute());
    expect(r.isError).toBe(true);
    expect(r.text).toContain("1: Openbaar bestuur en democratie");
    expect((await viaRunner("rijksfin_budget", { jaar: 2024, hoofdstuk: "VII", artikel: "1", niveau: "hoofdstuk" }, rfRoute())).isError).toBe(true);
  });

  test("V amounts are served when the table has them, and a note explains when it has none", async () => {
    const { out: none } = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "VII", vuo: "V" }, rfRoute());
    expect(rows(none)).toEqual([]);
    expect(JSON.stringify(none.notes)).toContain("partial 2018-2022");
    const v = (BUDGET["2024:OWB:B"] as Obj[]).map((r) => ({ ...r, vuo: "V", jaar: 2019 }));
    const { out } = await call("rijksfin_budget", { jaar: 2019, hoofdstuk: "B", vuo: "V", fase: "OWB" }, rfRoute({ budget: { "2019:OWB:B": v } }));
    expect(rows(out)).toHaveLength(1);
    expect(JSON.stringify(out.notes)).toContain("V 2019 is partial");
  });

  test("much money in rows of one phase: a note says that verschil is not underspending", async () => {
    const owb = BUDGET["2024:OWB:B"] as Obj[];
    const jv = owb.map((r) => ({ ...r, fase: "JV", artikel_nummer: "99", artikel_naam: "Anders" }));
    const { out } = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "B" }, rfRoute({ budget: { "2024:OWB:B": owb, "2024:JV:B": jv } }));
    expect(JSON.stringify(out.notes)).toContain("artikelen in maar één fase");
    const top = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "B", niveau: "hoofdstuk" }, rfRoute({ budget: { "2024:OWB:B": owb, "2024:JV:B": jv } }));
    expect(JSON.stringify(top.out.notes)).toContain("artikelen in maar één fase");
    const same = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "B" }, rfRoute({ budget: { "2024:OWB:B": owb, "2024:JV:B": owb.map((r) => ({ ...r, fase: "JV" })) } }));
    expect(JSON.stringify(same.out.notes)).not.toContain("artikelen in maar één fase");
  });

  test("a regeling renamed between the phases: the note is about the rows, not about the totals", async () => {
    const owb = BUDGET["2024:OWB:B"] as Obj[];
    const jv = owb.map((r) => ({ ...r, fase: "JV", regeling_detailniveau_naam: "Andere naam" }));
    const { out } = await call("rijksfin_budget", { jaar: 2024, hoofdstuk: "B", niveau: "regeling" }, rfRoute({ budget: { "2024:OWB:B": owb, "2024:JV:B": jv } }));
    expect(JSON.stringify(out.notes)).toContain("andere naam of code");
    expect(JSON.stringify(out.notes)).not.toContain("onder- of overbesteding");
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

  test("a hoofdstuk filter resolves a code or a name to the v2 id and shows the name", async () => {
    const route = rfRoute({ lists: LISTS(), drill: () => fixture("v2-drill-hoofdstuk-ocw.json") });
    for (const [hoofdstuk, naam] of [["VII", "Binnenlandse Zaken en Koninkrijksrelaties"], ["onderwijs", "Onderwijs, Cultuur en Wetenschap"]] as const) {
      const { out, urls } = await call("rijksfin_instruments", { jaar: 2024, hoofdstuk }, route);
      expect(out.filter).toEqual({ soort: "hoofdstuk", naam });
      const drill = urls.find((u) => u.includes("referrer=hoofdstuk")) ?? "";
      expect(new URLSearchParams(drill.split("?")[1]).get("referrer_id")).toBe(naam.toLowerCase());
    }
  });

  test("an unknown hoofdstuk lists every name", async () => {
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, hoofdstuk: "zzz" }, rfRoute({ lists: LISTS() }));
    expect(r.isError).toBe(true);
    expect(r.text).toContain("BES-fonds");
  });

  test("zoek counts the matches that top leaves out", async () => {
    const { out } = await call("rijksfin_instruments", { jaar: 2024, zoek: "gemeente", top: 5 }, rfRoute({ lists: LISTS() }));
    const total = fixture<{ total_results: number }>("v2-ontvangers-2024.json").total_results;
    expect(rows(out)).toHaveLength(5);
    expect(out.meer).toBe(total - 5 - ((out.nietGetoond as Obj | undefined)?.aantal as number | undefined ?? 0));
  });

  test("sorteer naam on a drill-down sorts here, and is refused when not every row was read", async () => {
    const { out, urls } = await call("rijksfin_instruments", { jaar: 2024, ontvanger: "Universiteit Utrecht", sorteer: "naam", top: 3 }, rfRoute({ lists: LISTS() }));
    expect(rows(out).map((r) => r.naam)).toEqual(["Bevorderen Ondernemerschap (directie TOP)", "Co-FIN ERA-NET Energiecall", "College voor de Rechten van de Mens"]);
    expect(out.meer).toBe(19);
    expect(urls.some((u) => u.includes("referrer=ontvanger") && u.includes("limit=200"))).toBe(true);
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, hoofdstuk: "onderwijs", sorteer: "naam" }, rfRoute({ lists: LISTS(), drill: () => fixture("v2-drill-hoofdstuk-ocw.json") }));
    expect(r.isError).toBe(true);
    expect(r.text).toContain("sorteer bedrag");
  });

  test("a list that answers 404 is an upstream error, not a crash", async () => {
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024 }, rfRoute({ lists: {} }));
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no ontvangers list for 2024");
  });

  test("an unknown name is an input error with candidates, not a silent zero", async () => {
    const route = rfRoute({ lists: LISTS(), drill: () => fixture("v2-drill-unknown.json") });
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, regeling: "zzzz niet bestaand" }, route);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Did you mean: Onderwijsdeel wo");
  });

  test.each([["'s-Gravenhage", "Gravenhage"], ["Gemeente 's-Gravenhage", "Gemeente%20Gravenhage"], ["100% voetbal", "100%20voetbal"], ["Voorbeeld B.V.", "Voorbeeld%20B.V."], ["Invest-NL N.V.", "Invest%20NL%20N.V."], ["Foto's", "Foto%27s"], ["bol.com", "bol.com"], ["R.K.V.V. Voorbeeld", "R.K.V.V.%20Voorbeeld"]])("zoek %s is sent as the words upstream matches", async (zoek, sent) => {
    const urls: string[] = [];
    const base = rfRoute({ lists: LISTS() });
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, zoek }, (u, c) => {
      urls.push(u.href);
      return base(u, c);
    });
    expect(r.isError).toBeFalsy();
    expect(urls.some((u) => u.includes(`search=${sent}&`))).toBe(true);
  });

  test("zoek without a word of two letters is an input error; no match explains how zoek works", async () => {
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, lijst: "regelingen", zoek: "a b" }, rfRoute({ lists: LISTS() }));
    expect(r.isError).toBe(true);
    const empty = { ...fixture<Obj>("v2-regelingen-search.json"), total: 0, total_results: 0, result: [] };
    const { out } = await call("rijksfin_instruments", { jaar: 2024, lijst: "regelingen", zoek: "kleren" }, rfRoute({ lists: { ...LISTS(), regelingen: empty } }));
    expect(JSON.stringify(out.notes)).toContain("begin van een woord");
  });

  test("a name with double quotes: the error says the source cannot drill down on it", async () => {
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, ontvanger: 'Stichting "De Voorbeelden"' }, rfRoute({ lists: LISTS(), drill: () => fixture("v2-drill-unknown.json") }));
    expect(r.isError).toBe(true);
    expect(r.text).toContain("cannot drill down");
    expect(r.text).not.toContain("Did you mean");
  });

  test("a name with _ drills down, without the split that reads _ as a wildcard", async () => {
    const drill = () => ({ ...fixture<Obj>("v2-drill-ontvanger-uu.json"), title: "Stichting H_Zorg" });
    const { out } = await call("rijksfin_instruments", { jaar: 2024, ontvanger: "Stichting H_Zorg" }, rfRoute({ lists: LISTS(), drill }));
    expect(rows(out).length).toBeGreaterThan(0);
    expect(out.perInstrument).toEqual([]);
    expect(JSON.stringify(out.notes)).toContain("wildcards");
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

  test.each([{ ontvanger: "Jan Voorbeeld" }, { ontvanger: "J.P.M. Voorbeeld" }, { zoek: "jan voorbeeld" }, { zoek: "Voorbeeld, J.P." }, { zoek: "Jan-Voorbeeld" }, { zoek: "Jan=Voorbeeld" }, { zoek: "Jan#Voorbeeld" }, { zoek: "Jan_Voorbeeld" }, { zoek: "jan.voorbeeld" }, { zoek: "Jan'Voorbeeld" }, { zoek: "J'Voorbeeld" }])("a person's name is refused before any request for it: %p", async (input) => {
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

  test("zoek on several words gives the same answer for a hidden ontvanger as for none", async () => {
    const none = { ...fixture<Obj>("v2-ontvangers-person.json"), total: 0, total_results: 0, result: [] };
    const hit = await call("rijksfin_instruments", { jaar: 2024, zoek: "voorbeeld bakkerij" }, route());
    const miss = await call("rijksfin_instruments", { jaar: 2024, zoek: "voorbeeld bakkerij" }, rfRoute({ lists: { ...LISTS(), ontvangers: none } }));
    expect(hit.out).toEqual(miss.out);
    expect(hit.out.nietGetoond).toBeUndefined();
  });

  test("bron of an ontvanger search leaves the search out: that URL lists the hidden names", async () => {
    const { out } = await call("rijksfin_instruments", { jaar: 2024, zoek: "voorbeeld" }, route());
    expect(String((out.bron as string[])[0])).toContain("/ontvangers?jaar=2024");
    expect(JSON.stringify(out.bron)).not.toContain("search");
  });

  test("a plain list counts what is hidden, without name or amount", async () => {
    const { out } = await call("rijksfin_instruments", { jaar: 2024 }, route());
    expect(rows(out)).toEqual([]);
    expect(out.nietGetoond).toEqual({ aantal: 1 });
    expect(JSON.stringify(out)).not.toMatch(/jan voorbeeld/i);
  });

  test("an unknown ontvanger never gets a person as a candidate", async () => {
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, ontvanger: "voorbeeld" }, rfRoute({ lists: { ...LISTS(), ontvangers: fixture("v2-ontvangers-person.json") }, drill: () => fixture("v2-drill-unknown.json") }));
    expect(r.isError).toBe(true);
    expect(r.text).not.toMatch(/jan voorbeeld/i);
  });

  test.each(["Jan\\ Voorbeeld", "Ja\\n Voorbeeld", "\\J. Voorbeeld", "Jan%Voorbeeld", "Jan_Voorbeeld", "Jan\u200B Voorbeeld", "Jan\u0007 Voorbeeld"])("a name upstream would read differently is refused before any request: %j", async (name) => {
    for (const key of ["ontvanger", "zoek"]) {
      const urls: string[] = [];
      const base = route();
      const r = await viaRunner("rijksfin_instruments", { jaar: 2024, [key]: name }, (u, c) => {
        urls.push(u.href);
        return base(u, c);
      });
      expect(r.isError).toBe(true);
      expect(urls).toEqual([]);
    }
  });

  test.each(["Jan Voorbeeld", "Universiteit Leiden"])("a drill-down that answers for another ontvanger is refused: %s", async (title) => {
    const drill = () => ({ ...fixture<Obj>("v2-drill-ontvanger-uu.json"), title });
    const r = await viaRunner("rijksfin_instruments", { jaar: 2024, ontvanger: "Universiteit Utrecht" }, rfRoute({ lists: LISTS(), drill }));
    expect(r.isError).toBe(true);
    expect(r.text).not.toMatch(/871|Voorbeeld/);
  });

  test("what is cached for a search holds neither the hidden name nor its amount", () => {
    const req = { kind: "list", lijst: "ontvangers", jaar: 2024, search: "voorbeeld", sort: "amount desc", limit: 200 } as const;
    expect(toWindow(fixture("v2-ontvangers-person.json"), req, "u")).toEqual({ total: null, totalResults: 1, rows: [{ naam: null, bedrag: null }] });
  });
});

describe("a hoofdstuk renamed within a range of years", () => {
  const renamed = (rows: unknown, naam: string) => (rows as Obj[]).map((r) => ({ ...r, jaar: 2025, hoofdstuk_naam: naam }));
  const budget = (later: string) =>
    Object.fromEntries(["OWB", "JV"].flatMap((f) => [
      [`2024:${f}:VII`, BUDGET[`2024:${f}:VII`]],
      [`2025:${f}:VII`, renamed(BUDGET[`2024:${f}:VII`], later)],
    ]));

  test("is said, with the years", async () => {
    const { out } = await call("rijksfin_budget", { jaar: 2024, totJaar: 2025, hoofdstuk: "VII" }, rfRoute({ budget: budget("Binnenlandse Zaken") }));
    expect((out.notes as string[]).join(" ")).toContain('2024 "Binnenlandse Zaken en Koninkrijksrelaties"; 2025 "Binnenlandse Zaken"');
  });

  test("no note where the name stays", async () => {
    const { out } = await call("rijksfin_budget", { jaar: 2024, totJaar: 2025, hoofdstuk: "VII" }, rfRoute({ budget: budget("Binnenlandse Zaken en Koninkrijksrelaties") }));
    expect((out.notes as string[]).join(" ")).not.toContain("named differently");
  });
});
