import { describe, expect, test } from "bun:test";
import { call, fails, fixture, queries, table, type Fake, type Obj } from "./helpers.ts";

const BRON = "Rijksdienst voor het Cultureel Erfgoed (RCE), CC BY 4.0";
const PAGE = "https://monumentenregister.cultureelerfgoed.nl/monumenten/";
const RM = "https://data.cultureelerfgoed.nl/term/id/rn/2/b2d9a59a-fe1e-4552-9a05-3c2acddff864";
const answers = (name: string): Fake => ({ register: () => fixture(name) });
const monuments = (r: Obj) => r.monumenten as Obj[];

describe("rce_monument by number", () => {
  test("a protected monument: status, function, period, architect, register page", async () => {
    const r = await call("rce_monument", { nummer: "518 422", maxTekens: 200 }, answers("detail-518422.json"));
    expect(r).toMatchObject({ rijksmonument: true, bron: BRON });
    expect(r.melding).toBeUndefined();
    const [m] = monuments(r);
    expect(m).toMatchObject({ nummer: "518422", status: "rijksmonument", naam: "Industria", gemeente: "Amsterdam", provincie: "Noord-Holland", pagina: `${PAGE}518422` });
    expect(m?.adressen).toContain("Dam 27, 1012JS Amsterdam");
    expect(m?.periodes).toContainEqual({ gebeurtenis: "vervaardiging", van: 1913, tot: 1916, naam: null, rol: null });
    expect((m?.omschrijving as string).length).toBe(201);
    expect(queries()).toHaveLength(1);
    expect(queries()[0]).toContain('VALUES ?nr { "518422" }');
  });

  test("status geen rijksmonument is never presented as protected", async () => {
    const r = await call("rce_monument", { nummer: "531006" }, answers("detail-531006.json"));
    expect(r.rijksmonument).toBe(false);
    expect(r.melding).toContain("NOT protected");
    expect(monuments(r)[0]).toMatchObject({ rijksmonument: false, status: "geen rijksmonument" });
  });

  test("the other parts of its complex", async () => {
    const r = await call("rce_monument", { nummer: "530908", maxOnderdelen: 1 }, answers("detail-530908.json"));
    expect(monuments(r)[0]?.complex).toEqual({
      nummer: "530907",
      naam: "2e Vrijzinnig Christelijk Lyceum",
      aantalAndere: 2,
      onderdelen: [{ nummer: "530909", naam: null, status: "rijksmonument", pagina: `${PAGE}530909` }],
    });
  });

  test("an unknown number is an answer, not an error", async () => {
    const r = await call("rce_monument", { nummer: "999999" });
    expect(r).toEqual({ rijksmonument: false, melding: expect.stringContaining("no monument with number 999999"), monumenten: [], bron: BRON });
  });

  test.each<[Obj, string]>([
    [{ nummer: '1" } DROP' }, "not a rijksmonumentnummer"],
    [{}, "either nummer or adres"],
    [{ nummer: "1", adres: "Dam 9 Amsterdam" }, "either nummer or adres"],
  ])("bad input %p", async (input, message) => {
    expect((await fails("rce_monument", input)).message).toContain(message);
    expect(queries()).toHaveLength(0);
  });
});

describe("rce_monument by address", () => {
  const PDOK = fixture("pdok-dam9.json") as { response: { docs: Obj[] } };
  const pdok = (more: Obj = {}) => () => ({ response: { numFound: 1, docs: [{ ...PDOK.response.docs[0], ...more }] } });
  const register = (q: string) => (q.includes("SELECT DISTINCT ?nr WHERE") ? table([{ nr: "518313" }, { nr: "518312" }]) : fixture("short-dam9.json"));

  test("several monuments at one address, by number", async () => {
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, { pdok: pdok(), register });
    expect(r).toMatchObject({ adres: "Dam 9, 1012JS Amsterdam", rijksmonument: true, bron: BRON });
    expect(monuments(r).map((m) => [m.nummer, m.pagina])).toEqual([["518312", `${PAGE}518312`], ["518313", `${PAGE}518313`]]);
    expect(queries()).toHaveLength(2);
  });

  test("an address without a monument says so, and what the register does not contain", async () => {
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, { pdok: pdok() });
    expect(r).toMatchObject({ rijksmonument: false, monumenten: [], bron: BRON });
    expect(r.melding).toContain("gemeentelijk or provinciaal");
    expect(queries()).toHaveLength(1);
  });

  test("a monument under another letter at the same number is not claimed for the address", async () => {
    const other = table([
      { nr: "1", k: "status", a: RM },
      { nr: "1", k: "adres", a: "Dam", b: "9 B", c: "1012JS", d: "Amsterdam" },
    ]);
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, {
      pdok: pdok({ huisletter: "A", adresseerbaarobject_id: "" }),
      register: (q) => (q.includes("SELECT DISTINCT ?nr WHERE") ? table([{ nr: "1" }]) : other),
    });
    expect(r).toMatchObject({ rijksmonument: false, monumenten: [] });
    expect((r.ookOpDitHuisnummer as Obj[]).map((m) => m.nummer)).toEqual(["1"]);
    expect(r.melding).toContain("another letter");
  });

  test("an unknown address is bad input", async () => {
    expect((await fails("rce_monument", { adres: "Nergensstraat 1 Nergens" })).message).toContain("Nergensstraat 1 Nergens");
  });
});

describe("rce_search", () => {
  test("total and rows from one query", async () => {
    const r = await call("rce_search", { gemeente: "gemeente Enschede", tekst: "Molen", limit: 3 }, { register: (q) => (q.includes('("totaal" AS ?k)') ? fixture("search-molens.json") : undefined) });
    const rows = r.rows as Obj[];
    expect(r).toMatchObject({ gefilterd: { gemeente: "Enschede", tekst: "molen" }, bron: BRON });
    expect(r.totaal).toBeGreaterThanOrEqual(rows.length);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.pagina).toBe(`${PAGE}${row.nummer}`);
    // the gemeente list once, then one search
    expect(queries()).toHaveLength(2);
    expect(queries()[1]).toContain("SELECT DISTINCT");
    expect(queries()[1]).toContain("LIMIT 3");
  });

  test.each<[Obj, string, string]>([
    [{}, "no filter given", "at least one"],
    [{ gemeente: "Bergen" }, 'more than one gemeente is called "Bergen"', "Bergen (L); Bergen (NH)"],
    [{ gemeente: "Enschedee" }, 'under gemeente "Enschedee"', "Did you mean: Enschede?"],
    [{ functie: "ruimtestation" }, "no function matches", "molen"],
    [{ bouwjaarVan: 1910, bouwjaarTot: 1900 }, "after bouwjaarTot", "Swap"],
    [{ tekst: '"""' }, "tekst holds no word", ""],
  ])("bad input %p", async (input, message, hint) => {
    const e = await fails("rce_search", input);
    expect(e.message).toContain(message);
    expect(`${e.message} ${e.hint ?? ""}`).toContain(hint);
  });

  test("near an address: nearest first, outside the radius left out", async () => {
    const at = { response: { numFound: 1, docs: [{ type: "adres", weergavenaam: "Dam 9, 1012JS Amsterdam", centroide_ll: "POINT(4.894385 52.372729)" }] } };
    const points = table([
      { nr: "2", a: "POINT(4.894385 52.373629)" },
      { nr: "1", a: "POINT(4.894385 52.373179)" },
      { nr: "3", a: "POINT(4.894385 52.379)" },
    ]);
    const short = table([
      { nr: "2", k: "status", a: RM },
      { nr: "1", k: "status", a: RM },
    ]);
    const r = await call("rce_search", { bij: "Dam 9 Amsterdam", straalM: 150 }, { pdok: () => at, register: (q) => (q.includes("geof:sfWithin") ? points : short) });
    expect((r.rows as Obj[]).map((m) => [m.nummer, m.afstandM])).toEqual([["1", 50], ["2", 100]]);
    expect(r.totaal).toBe(2);
  });

  test("a whole place is not a point for bij", async () => {
    const at = { response: { numFound: 1, docs: [{ type: "woonplaats", weergavenaam: "Enschede", centroide_ll: "POINT(6.89 52.22)" }] } };
    const e = await fails("rce_search", { bij: "Enschede" }, { pdok: () => at });
    expect(e.message).toContain("not a point");
  });
});

describe("rce_count", () => {
  test("per aard in one gemeente", async () => {
    const r = await call("rce_count", { per: "aard", gemeente: "Enschede" }, { register: (q) => (q.includes('("totaal" AS ?k)') ? fixture("count-enschede.json") : undefined) });
    expect(r).toMatchObject({ totaal: 149, zonderGemeente: 0, rows: [{ naam: "onroerend gebouwd", aantal: 147 }, { naam: "archeologisch", aantal: 2 }], bron: BRON });
  });

  test("says how many have no gemeente", async () => {
    const rows = table([
      { k: "rij", a: "Enschede", n: "149" },
      { k: "rij", n: "339" },
      { k: "totaal", n: "488" },
      { k: "zonderGemeente", n: "339" },
    ]);
    const r = await call("rce_count", { per: "gemeente" }, { register: () => rows });
    expect(r).toMatchObject({ totaal: 488, zonderGemeente: 339, groepen: 1, rows: [{ naam: "Enschede", aantal: 149 }] });
    expect((r.notities as string[])[0]).toContain("339 of these 488");
    expect(queries()).toHaveLength(1);
  });

  test("architect: who matched", async () => {
    const r = await call("rce_count", { architect: "Cuypers" }, answers("count-architect.json"));
    expect((r.architecten as Obj[])[0]?.naam).toContain("Cuypers");
    expect(queries()[0]).toContain('CONTAINS(LCASE(?actor), "cuypers")');
  });
});

describe("upstream trouble has its own message", () => {
  test("a server error", async () => {
    const e = await fails("rce_count", {}, { register: () => new Response("boom", { status: 500 }) });
    expect(e._tag).toBe("UpstreamError");
  });

  test.each(["rce_count", "rce_search"])("%s: an answer without a total is not read as zero", async (name) => {
    const e = await fails(name, { provincie: "Utrecht" });
    expect(e._tag).toBe("UpstreamError");
    expect(e.message).toContain("no total");
  });

  test("an empty value list is an error, not an unknown gemeente", async () => {
    const e = await fails("rce_count", { gemeente: "Enschede" }, { register: () => table([]) });
    expect(e._tag).toBe("UpstreamError");
  });
});

/** The query without its string literals: hostile text must not change it. */
function skeleton(query: string): string {
  return query.replace(/"(?:[^"\\\n\r]|\\.)*"/g, '""');
}

describe("user text never becomes query syntax", () => {
  const HOSTILE = ['x\\', "x')}#", "x\\u0022)}LIMIT", "x\\\\\\u0022", "x}UNION{?s?p?o}"];
  const total: Fake = { register: (q) => (q.includes('("totaal" AS ?k)') ? table([{ k: "totaal", n: "0" }]) : undefined) };

  test.each(["tekst", "architect"])("%s", async (field) => {
    await call("rce_count", { [field]: "plain" }, total);
    const plain = skeleton(queries()[0] ?? "");
    for (const word of HOSTILE) {
      await call("rce_count", { [field]: word }, total);
      expect(skeleton(queries()[0] ?? "")).toBe(plain);
    }
  });

  test.each(["gemeente", "woonplaats", "functie"])("%s only selects values from the register's own lists", async (field) => {
    for (const word of [...HOSTILE, 'Enschede" } ?x ?y "\n']) {
      const e = await fails("rce_count", { [field]: word }, total);
      expect(e._tag).toBe("ToolInputError");
      expect(queries().every((q) => !q.includes("UNION{"))).toBe(true);
    }
  });
});
