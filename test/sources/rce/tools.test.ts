import { describe, expect, test } from "bun:test";
import { TIMEOUT_MS } from "../../../src/sources/rce/client.ts";
import { surnameOf } from "../../../src/sources/rce/filters.ts";
import { json } from "../../support/effect.ts";
import { call, fails, fixture, queries, table, testSession, type Fake, type Obj } from "./helpers.ts";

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
    expect(monuments(r)[0]?.complexen).toEqual([
      { nummer: "530907", naam: "2e Vrijzinnig Christelijk Lyceum", aantalAndere: 2, onderdelen: [{ nummer: "530909", naam: null, status: "rijksmonument", pagina: `${PAGE}530909` }] },
    ]);
  });

  test("an unknown number is an answer, not an error, and no verdict", async () => {
    const r = await call("rce_monument", { nummer: "999999" });
    expect(r).toEqual({ rijksmonument: null, melding: expect.stringContaining("no monument or complex with number 999999"), monumenten: [], bron: BRON });
  });

  test("a complex number gives the complex, its parts with status and the complex page", async () => {
    const part = (nr: string, c: string) => ({ nr, k: "onderdeel", a: "2e Lyceum", c });
    const rows = table([part("530909", RM), part("530908", RM), part("531546", "x/3e79bb7c-b459-4998-a9ed-78d91d069227")]);
    const r = await call("rce_monument", { nummer: "530907", maxOnderdelen: 2 }, { register: (q) => (q.includes('ceo:complexnummer "530907"') ? rows : undefined) });
    expect(r).toMatchObject({
      rijksmonument: null,
      monumenten: [],
      complex: {
        nummer: "530907",
        naam: "2e Lyceum",
        aantalOnderdelen: 3,
        onderdelen: [{ nummer: "530908", status: "rijksmonument", pagina: `${PAGE}530908` }, { nummer: "530909" }],
        pagina: "https://monumentenregister.cultureelerfgoed.nl/complexen/530907",
      },
    });
    expect(r.melding).toContain("number of a complex");
  });

  test.each(["complex 530907", "Complexnummer: 530907", "complex nr. 530907"])("%s asks the complex", async (nummer) => {
    const rows = table([{ nr: "530909", k: "onderdeel", a: "2e Lyceum", c: RM }]);
    const r = await call("rce_monument", { nummer }, { register: (q) => (q.includes('ceo:complexnummer "530907"') ? rows : undefined) });
    expect((r.complex as Obj).nummer).toBe("530907");
    expect(queries()).toHaveLength(1);
  });

  test("two complexes are both shown", async () => {
    const rows = table([
      { nr: "1", k: "status", a: RM },
      { nr: "1", k: "complex", a: "10", b: "Eerste" },
      { nr: "1", k: "complex", a: "11", b: "Tweede" },
    ]);
    const r = await call("rce_monument", { nummer: "1" }, { register: () => rows });
    expect((monuments(r)[0]?.complexen as Obj[]).map((c) => c.naam)).toEqual(["Eerste", "Tweede"]);
  });

  test("function labels without code suffixes, each once", async () => {
    const rows = table([{ nr: "1", k: "status", a: RM }, { nr: "1", k: "functie", a: "Boerderij (M)" }, { nr: "1", k: "functie", a: "Boerderij(M)" }]);
    const r = await call("rce_monument", { nummer: "1" }, { register: () => rows });
    expect(monuments(r)[0]?.oorspronkelijkeFunctie).toEqual(["Boerderij"]);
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
  const register = (q: string) => (q.includes('("adres" AS ?k) ?a') ? table(["518313", "518312"].map((nr) => ({ nr, k: "adres", a: "Dam", b: "9", c: "1012JS", d: "Amsterdam" }))) : fixture("short-dam9.json"));

  test("several monuments at one address, by number", async () => {
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, { pdok: pdok(), register });
    expect(r).toMatchObject({ adres: "Dam 9, 1012JS Amsterdam", rijksmonument: true, bron: BRON });
    expect(monuments(r).map((m) => [m.nummer, m.pagina])).toEqual([["518312", `${PAGE}518312`], ["518313", `${PAGE}518313`]]);
    expect(queries()).toHaveLength(2);
  });

  /** Dam 9 with no register address; `near` are protected monuments without a BAG address around the point. */
  const unregistered = (near: [string, string][]): Fake => ({
    pdok: pdok({ centroide_ll: "POINT(4.894385 52.372729)" }),
    register: (q) => {
      if (q.includes("geof:sfWithin")) return table(near.map(([nr, a]) => ({ nr, a })));
      if (q.includes('("eenAdres" AS ?k)')) return table(near.flatMap(([nr]) => [{ nr, k: "status", a: RM }, { nr, k: "naam", a: `naam ${nr}` }, { nr, k: "functie", a: "Woonhuis(K)" }]));
      return undefined;
    },
  });

  test("an address without a match is not a no: null, and the near monuments without an address", async () => {
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, unregistered([["4296", "POINT(4.894385 52.373062)"], ["9", "POINT(4.894385 52.375)"]]));
    expect(r).toMatchObject({ rijksmonument: null, monumenten: [], bron: BRON });
    expect(r.kandidaten).toEqual([{ nummer: "4296", naam: "naam 4296", functie: "Woonhuis", afstandM: 37, pagina: `${PAGE}4296` }]);
    expect(r.melding).toContain("No monument is registered under this address");
    expect(r.melding).toContain("kandidaten");
    expect(queries()[1]).toContain("FILTER NOT EXISTS { ?s ceo:heeftBasisregistratieRelatie/ceo:heeftBAGRelatie");
  });

  test("at most ten candidates, nearest first, with the number within 75 m, and no guess", async () => {
    const near = Array.from({ length: 12 }, (_, i): [string, string] => [String(13 - i), `POINT(4.894385 ${52.372729 + (13 - i) / 100_000})`]);
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, unregistered(near));
    expect((r.kandidaten as Obj[]).map((k) => k.nummer)).toEqual(["2", "3", "4", "5", "6", "7", "8", "9", "10", "11"]);
    expect(r.aantalKandidaten).toBe(12);
    expect(r.melding).toContain("nearest 10 of 12");
    expect(r.melding).not.toContain("most likely");
  });

  test("one candidate: no guess either", async () => {
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, unregistered([["4296", "POINT(4.894385 52.373062)"]]));
    expect(r.aantalKandidaten).toBe(1);
    expect(r.melding).not.toContain("most likely");
  });

  test("an ordinary address: most likely not a rijksmonument, and what the register does not contain", async () => {
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, unregistered([]));
    expect(r).toMatchObject({ rijksmonument: null, monumenten: [] });
    expect(r.kandidaten).toBeUndefined();
    expect(r.melding).toContain("most likely not a rijksmonument");
    expect(r.melding).toContain("Gemeentelijke");
    expect(queries()).toHaveLength(2);
  });

  const found = (b: string, more: Obj = {}) => table([{ nr: "1", k: "adres", a: "Dam", b, c: "1012JS", d: "Amsterdam", ...more } as Record<string, string>]);
  const protectedOne = table([{ nr: "1", k: "status", a: RM }]);
  const at = (b: string, more: Obj = {}) => (q: string) => (q.includes('("adres" AS ?k) ?a') ? found(b, more) : q.includes("geof:sfWithin") ? undefined : protectedOne);

  test("a monument under another letter at the same number is not claimed for the address", async () => {
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, { pdok: pdok({ huisletter: "A", adresseerbaarobject_id: "" }), register: at("9 B") });
    expect(r).toMatchObject({ rijksmonument: null, monumenten: [] });
    expect((r.ookOpDitHuisnummer as Obj[]).map((m) => m.nummer)).toEqual(["1"]);
    expect(r.melding).toContain("another letter");
  });

  test("registered at the plain number: claimed with a note when the BAG objects cannot be compared", async () => {
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, { pdok: pdok({ huisletter: "A" }), register: at("9") });
    expect(r.rijksmonument).toBe(true);
    expect(r.melding).toContain("registered at number 9 without a letter");
  });

  test("registered at the plain number as another BAG object: beside, not claimed", async () => {
    const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, { pdok: pdok({ huisletter: "A", adresseerbaarobject_id: "0363010000614573" }), register: at("9", { g: "0363010000000001" }) });
    expect(r).toMatchObject({ rijksmonument: null, monumenten: [] });
    expect((r.ookOpDitHuisnummer as Obj[]).map((m) => m.nummer)).toEqual(["1"]);
  });

  test("an unknown address is bad input", async () => {
    expect((await fails("rce_monument", { adres: "Nergensstraat 1 Nergens" })).message).toContain("Nergensstraat 1 Nergens");
  });
});

describe("rce_search", () => {
  test("total and page numbers first, then the facts of that page: the filters run in one query only", async () => {
    const register = (q: string) => (q.includes('"totaal"') ? fixture("search-molens-page.json") : q.includes('("eenAdres" AS ?k)') ? fixture("search-molens-facts.json") : undefined);
    const r = await call("rce_search", { gemeente: "gemeente Enschede", tekst: "Molen", limit: 3 }, { register });
    const rows = r.rows as Obj[];
    expect(r).toMatchObject({ gefilterd: { gemeente: "Enschede", tekst: "molen" }, bron: BRON });
    expect(rows.map((x) => x.nummer)).toEqual(["15304", "18883"]);
    expect(r.totaal).toBe(2);
    for (const row of rows) expect(row.pagina).toBe(`${PAGE}${row.nummer}`);
    // the gemeente list once, then the page, then its facts
    const [, page, facts] = queries();
    expect(queries()).toHaveLength(3);
    expect(page).toContain("LIMIT 3");
    expect(facts).not.toContain("gemeentenaam ?gm");
    expect(facts).not.toContain("?t0");
  });

  test("nothing found: no second query", async () => {
    const r = await call("rce_search", { provincie: "Utrecht" }, { register: () => table([{ k: "totaal", a: "0" }]) });
    expect(r).toMatchObject({ totaal: 0, rows: [] });
    expect(queries()).toHaveLength(1);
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

  test("distances are whole metres, and a radius of 15 m is not one of 10", async () => {
    const at = { response: { numFound: 1, docs: [{ type: "adres", weergavenaam: "Dam 9, 1012JS Amsterdam", centroide_ll: "POINT(4.894385 52.372729)" }] } };
    const points = table([{ nr: "1", a: "POINT(4.894385 52.372855)" }, { nr: "2", a: "POINT(4.894385 52.372828)" }]);
    const short = table([{ nr: "1", k: "status", a: RM }, { nr: "2", k: "status", a: RM }]);
    const r = await call("rce_search", { bij: "Dam 9 Amsterdam", straalM: 15 }, { pdok: () => at, register: (q) => (q.includes("geof:sfWithin") ? points : short) });
    expect((r.rows as Obj[]).map((m) => [m.nummer, m.afstandM])).toEqual([["2", 11], ["1", 14]]);
  });

  test("a village is pointed to its gemeente, a province to provincie, a function to tekst", async () => {
    const pdok = (u: URL) => ({
      response: {
        numFound: 1,
        docs: [u.pathname.endsWith("reverse") ? { gemeentenaam: "Landgraaf" } : { type: "wijk", weergavenaam: "Wijk 00 Schaesberg", centroide_ll: "POINT(6.02 50.9)" }],
      },
    });
    expect((await fails("rce_search", { gemeente: "Schaesberg" }, { pdok })).hint).toContain('give gemeente="Landgraaf"');
    // PDOK's best guess carries another name: its gemeente is no advice
    expect((await fails("rce_search", { gemeente: "Schaesbrg" }, { pdok })).hint ?? "").not.toContain("Landgraaf");
    expect((await fails("rce_search", { gemeente: "Friesland" })).hint).toContain('provincie="Friesland"');
    expect((await fails("rce_search", { functie: "hunebed" })).hint).toContain("tekst");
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

  test("bij with architect: who matched within the radius, without another request", async () => {
    const at = { response: { numFound: 1, docs: [{ type: "adres", weergavenaam: "Dam 9, 1012JS Amsterdam", centroide_ll: "POINT(4.894385 52.372729)" }] } };
    const points = table([
      { nr: "1", a: "POINT(4.894385 52.373179)", b: "Berlage, H.P.|Cuypers, P.J.H." },
      { nr: "2", a: "POINT(4.894385 52.373629)", b: "Cuypers, P.J.H." },
      { nr: "3", a: "POINT(4.894385 52.379)", b: "Cuypers, J." },
    ]);
    const short = table([{ nr: "1", k: "status", a: RM }, { nr: "2", k: "status", a: RM }]);
    const r = await call("rce_search", { bij: "Dam 9 Amsterdam", straalM: 150, architect: "Cuypers" }, { pdok: () => at, register: (q) => (q.includes("geof:sfWithin") ? points : short) });
    expect(r.architecten).toEqual([{ naam: "Cuypers, P.J.H.", aantal: 2 }, { naam: "Berlage, H.P.", aantal: 1 }]);
    expect((r.notities as string[]).join(" ")).toContain("`architecten`");
    expect(queries()).toHaveLength(2);
    expect(queries()[0]).toContain("GROUP_CONCAT(DISTINCT STR(?actor)");
  });

  test("a whole place is not a point for bij", async () => {
    const at = { response: { numFound: 1, docs: [{ type: "woonplaats", weergavenaam: "Enschede", centroide_ll: "POINT(6.89 52.22)" }] } };
    const e = await fails("rce_search", { bij: "Enschede" }, { pdok: () => at });
    expect(e.message).toContain("not a point");
  });
});

describe("rce_count", () => {
  test("per aard in one gemeente", async () => {
    const r = await call("rce_count", { per: "aard", gemeente: "Enschede" }, { register: (q) => (q.includes('"totaal"') ? fixture("count-enschede.json") : undefined) });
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
    expect(queries()[0]).toContain('CONTAINS(LCASE(STRBEFORE(CONCAT(STR(?actor), ";"), ";")), "cuypers")');
  });

  /** Answers a count query: no hits while the query still holds `miss`. */
  const architectFake = (miss: string): Fake => ({
    register: (q) => (q.includes(miss) ? table([{ k: "totaal", n: "0" }]) : table([{ k: "rij", a: "Utrecht", n: "2" }, { k: "totaal", n: "2" }, { k: "architect", a: "Rietveld, G.Th.", n: "2" }])),
  });

  test("architect of several words without a hit: the surname only, as a whole word, and it says so", async () => {
    const r = await call("rce_count", { architect: "Johannes Duiker" }, architectFake('"johannes"'));
    expect(r).toMatchObject({ totaal: 2, gefilterd: { architect: "duiker" } });
    const notes = (r.notities as string[]).join(" ");
    expect(notes).toContain('"duiker" only');
    expect(notes).toContain('"johannes duiker" as architect with these filters');
    expect(queries()).toHaveLength(2);
    expect(queries()[1]).toContain('"(^|[^\\\\p{L}\\\\p{N}])duiker($|[^\\\\p{L}\\\\p{N}])"');
  });

  test.each<[string, string[]]>([
    ["Johannes Duiker", ["duiker"]],
    ["Michel de Klerk", ["klerk"]],
    ["Jacobus Johannes Pieter Oud", ["oud"]],
    ["J.J.P. Oud", ["oud"]],
    ["A.L. van Gendt", ["gendt"]],
    ["Alfred Tepe", ["tepe"]],
    ["C.H. Peters", ["peters"]],
    ["Rietveld, G.Th.", ["rietveld"]],
    ["Gendt, Adolf van", ["gendt"]],
    ["Pierre Cuypers jr.", ["cuypers"]],
    ["Joseph Cuypers sr", ["cuypers"]],
    ["Jan Stuyt zn", ["stuyt"]],
    ["P J Cuypers", ["cuypers"]],
  ])("surname of %s", (input, expected) => {
    expect(surnameOf(input)).toEqual(expected);
  });

  test("a surname that is all that was asked is not retried", async () => {
    await call("rce_count", { architect: "de Klerk" }, architectFake('"klerk"'));
    expect(queries()).toHaveLength(1);
  });

  test("no second search when the first was slow: both would not fit the tool's 60 seconds", async () => {
    let n = 0;
    const register = (q: string) => {
      if (!q.includes('"totaal"')) return undefined;
      return n++ === 0 ? new Promise<Response>(() => {}) : table([{ k: "totaal", n: "0" }]);
    };
    const r = await call("rce_count", { architect: "Johannes Duiker" }, { register });
    expect(r).toMatchObject({ totaal: 0, gefilterd: { architect: "johannes duiker" } });
    expect((r.notities as string[]).join(" ")).toContain('architect="duiker"');
    expect(queries()).toHaveLength(2);
  });

  test("only the name counts, not the source after \";\"", async () => {
    await call("rce_count", { architect: "Rotterdam" }, architectFake('"nobody"'));
    expect(queries()[0]).toContain('LCASE(STRBEFORE(CONCAT(STR(?actor), ";"), ";"))');
  });

  test("several words that match are kept, and one word without a hit is not retried", async () => {
    const r = await call("rce_count", { architect: "Gerrit Rietveld" }, architectFake('"nobody"'));
    expect(r.gefilterd).toMatchObject({ architect: "gerrit rietveld" });
    const none = await call("rce_count", { architect: "Gerrit" }, architectFake('"gerrit"'));
    expect(none.totaal).toBe(0);
    expect(queries()).toHaveLength(1);
  });

  test("more than eight architects: says that only eight are listed", async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ k: "architect", a: `Cuypers ${i}`, n: String(9 - i) }));
    const r = await call("rce_count", { architect: "Cuypers" }, { register: () => table([{ k: "rij", a: "Utrecht", n: "45" }, { k: "totaal", n: "45" }, ...many]) });
    expect(r.architecten).toHaveLength(8);
    expect((r.notities as string[]).join(" ")).toContain("8 architects with the most monuments");
  });

  test("a group name twice is an error, not two rows", async () => {
    const rows = table([{ k: "rij", a: "Winkel", n: "1" }, { k: "rij", a: "Winkel", n: "1" }, { k: "totaal", n: "2" }]);
    const e = await fails("rce_count", { per: "functie" }, { register: () => rows });
    expect(e._tag).toBe("UpstreamError");
    expect(e.message).toContain('"Winkel" twice');
  });

  /**
   * Real answers of 2026-12-25. Grouped on the bare REPLACE() in a subquery, Virtuoso gave a row per monument
   * and name; with STR() around it a row per name. The numbers are those of the 23 monuments, listed one by one.
   */
  test("per function with an architect: the group key is a string, so each name is one row", async () => {
    const register = (q: string) => fixture(/BIND\(STR\(REPLACE\(.*?\)\) AS \?a\)/.test(q) ? "count-berlage.json" : "count-berlage-split.json");
    const r = await call("rce_count", { per: "functie", top: 400, architect: "Berlage" }, { register });
    expect(r).toMatchObject({ totaal: 23, zonderGemeente: 0, groepen: 16 });
    expect(r.zonderFunctie).toBeUndefined();
    const once = ["Boomgroep", "Hek", "Kantoorgebouw", "Kiosk", "Onderwijs en wetenschap", "Paviljoen", "Pergola", "Siervaas", "Tuin", "Verkeersbrug", "Vijver", "Voetgangersbrug", "Winkelmagazijn"];
    expect(r.rows).toEqual([{ naam: "Woonhuis", aantal: 14 }, { naam: "Winkel", aantal: 3 }, { naam: "Museum", aantal: 2 }, ...once.map((naam) => ({ naam, aantal: 1 }))]);
  });

  test("the split answer itself is refused, never added up", async () => {
    const e = await fails("rce_count", { per: "functie", architect: "Berlage" }, answers("count-berlage-split.json"));
    expect(e._tag).toBe("UpstreamError");
    expect(e.message).toContain("twice");
  });

  test.each<[string, Obj, string]>([
    ["the monuments without a function", { k: "rij", n: "1" }, '"zonderFunctie" twice'],
    ["an architect", { k: "architect", a: "Berlage, H.P. ; Utrecht", n: "1" }, '"Berlage, H.P. ; Utrecht" twice'],
  ])("%s in two rows: an error too", async (_what, row, message) => {
    const rows = table([row as Record<string, string>, row as Record<string, string>, { k: "totaal", n: "2" }]);
    const e = await fails("rce_count", { per: "functie", architect: "Berlage" }, { register: () => rows });
    expect(e.message).toContain(message);
  });

  test("rows that add up to less than the total miss monuments: an error", async () => {
    const rows = table([{ k: "rij", a: "Winkel", n: "1" }, { k: "totaal", n: "2" }]);
    const e = await fails("rce_count", { per: "functie" }, { register: () => rows });
    expect(e._tag).toBe("UpstreamError");
    expect(e.message).toContain("groups of 1 monuments for a total of 2");
  });

  test("rce_search refuses an architect in two rows as well", async () => {
    const row = { k: "architect", a: "Berlage, H.P. ; Utrecht", b: "1" };
    const e = await fails("rce_search", { architect: "Berlage" }, { register: () => table([row, row, { k: "totaal", a: "2" }]) });
    expect(e._tag).toBe("UpstreamError");
    expect(e.message).toContain('"Berlage, H.P. ; Utrecht" twice');
  });

  test("the woonplaats note: monuments without a gemeente, and no gemeente under 1 % of them", async () => {
    const places = table([
      { a: "Hoorn", b: "Hoorn", n: "900" },
      { a: "Hoorn", b: "Terschelling", n: "90" },
      { a: "Hoorn", b: "Medemblik", n: "3" },
      { a: "Hoorn", n: "7" },
    ]);
    const register = (q: string) => (q.includes("GROUP BY ?a ?b LIMIT 10000") ? places : q.includes('"totaal"') ? table([{ k: "totaal", a: "0" }]) : undefined);
    const notes = ((await call("rce_search", { woonplaats: "Hoorn" }, { register })).notities as string[]).join(" ");
    expect(notes).toContain("Hoorn 900, Terschelling 90");
    expect(notes).not.toContain("Medemblik");
    expect(notes).toContain("7 without a gemeente");
  });

  test("a woonplaats in two gemeenten: counted together, with the number per gemeente", async () => {
    const register = (q: string) => (q.includes('"totaal"') ? table([{ k: "rij", a: "Laren", n: "121" }, { k: "totaal", n: "121" }]) : undefined);
    const r = await call("rce_count", { woonplaats: "Laren" }, { register });
    expect((r.notities as string[]).join(" ")).toContain("Laren 85, Lochem 36");
    const one = await call("rce_count", { woonplaats: "Laren", gemeente: "Enschede" }, { register });
    expect((one.notities as string[]).join(" ")).not.toContain("Lochem 36");
  });
});

describe("what every list and count says about the register", () => {
  const NATIONAL = "Only rijksmonumenten (national): gemeentelijke and provinciale monuments are not in this register.";

  test.each<[string, Obj, string]>([
    ["rce_search", { provincie: "Utrecht" }, "a"],
    ["rce_count", { provincie: "Utrecht" }, "n"],
  ])("%s: only national monuments", async (name, input, column) => {
    const r = await call(name, input, { register: () => table([{ k: "totaal", [column]: "0" }]) });
    expect(r.notities).toContain(NATIONAL);
  });

  test("the size of the gaps, without figures that age", async () => {
    const register = (q: string) => (q.includes('"totaal"') ? table([{ k: "totaal", a: "0", n: "0" }]) : undefined);
    const input = { gemeente: "Enschede", bouwjaarVan: 1900, architect: "Cuypers" };
    const search = ((await call("rce_search", input, { register })).notities as string[]).join(" ");
    expect(search).toContain("about a quarter of the monuments");
    expect(search).toContain("A few hundred monuments have no gemeente");
    expect(search).toContain("about one monument in ten");
    expect(search).toContain("tekst");
    expect(search).not.toContain("architecten");
    const counted = ((await call("rce_count", input, { register })).notities as string[]).join(" ");
    expect(counted).not.toContain("A few hundred monuments have no gemeente");
    expect(counted).not.toMatch(/63 132|16 500/);
  });

  test.each<[Obj]>([[{ tekst: "de grote kerk met de hoge toren in Delft" }], [{ architect: "a b c d e" }]])("more than four words is refused, never cut: %p", async (input) => {
    const e = await fails("rce_count", input);
    expect(e.message).toContain("5 words");
    expect(e.hint).toContain("quotes");
    expect(queries()).toHaveLength(0);
  });
});

describe("upstream trouble has its own message", () => {
  test("a server error, after one retry: a heavy query is not repeated more often", async () => {
    const e = await fails("rce_count", {}, { register: () => new Response("boom", { status: 500 }) });
    expect(e._tag).toBe("UpstreamError");
    expect(queries()).toHaveLength(2);
  });

  test.each(["rce_count", "rce_search"])("%s: an answer without a total is not read as zero", async (name) => {
    const e = await fails(name, { provincie: "Utrecht" });
    expect(e._tag).toBe("UpstreamError");
    expect(e.message).toContain("no total");
  });

  test("a page instead of an answer is an outage, with advice", async () => {
    const e = await fails("rce_count", {}, { register: () => new Response("<html>maintenance</html>", { status: 200 }) });
    expect(e._tag).toBe("UpstreamError");
    expect(e).toMatchObject({ status: 503 });
    expect(e.message).toContain("try again");
  });

  test("a query the endpoint cannot run is bad input with advice, not an outage", async () => {
    const body = { message: "Virtuoso 37000 Error SQ200: The length of generated SQL text has exceeded 10000 lines of code\n\nSPARQL query:\nSELECT ?s WHERE { ?s ?p ?o }" };
    const e = await fails("rce_count", { tekst: "toren" }, { register: () => json(body, 400) });
    expect(e._tag).toBe("ToolInputError");
    expect(e.hint).toContain("fewer words or filters");
    expect(queries()).toHaveLength(1);
  });

  test("tekst and architect together hold at most four words", async () => {
    const e = await fails("rce_count", { tekst: "grote hoge toren", architect: "Jan Stuyt" });
    expect(e.message).toContain("5 words");
    expect(queries()).toHaveLength(0);
  });

  test.each<[string, Obj, Record<string, string>[]]>([
    ["a group twice", { per: "functie" }, [{ k: "rij", a: "Winkel", n: "1" }, { k: "rij", a: "Winkel", n: "1" }, { k: "totaal", n: "2" }]],
    ["no total", {}, []],
  ])("a broken answer (%s) is not cached", async (_, input, rows) => {
    const session = testSession({ register: () => table(rows) });
    try {
      for (let i = 0; i < 2; i++) await expect(session.call("rce_count", input)).rejects.toMatchObject({ _tag: "UpstreamError" });
      expect(queries()).toHaveLength(2);
    } finally {
      await session.dispose();
    }
  });

  test("each attempt gets 20 seconds: the retry fits inside the tool's 60", async () => {
    await call("rce_count", {}, { register: () => table([{ k: "totaal", n: "0" }]) });
    expect(TIMEOUT_MS).toBe(20_000);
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
  const total: Fake = { register: (q) => (q.includes('"totaal"') ? table([{ k: "totaal", n: "0" }]) : undefined) };

  test.each(["tekst", "architect"])("%s", async (field) => {
    // a short and a long word build different filters for tekst: compare like with like
    const skeletonFor = async (word: string) => {
      await call("rce_count", { [field]: word }, total);
      return skeleton(queries()[0] ?? "");
    };
    const short = await skeletonFor("abc");
    const long = await skeletonFor("plainword");
    for (const word of HOSTILE) expect(await skeletonFor(word)).toBe(word.length > 4 ? long : short);
  });

  test.each(["gemeente", "woonplaats", "functie"])("%s only selects values from the register's own lists", async (field) => {
    for (const word of [...HOSTILE, 'Enschede" } ?x ?y "\n']) {
      const e = await fails("rce_count", { [field]: word }, total);
      expect(e._tag).toBe("ToolInputError");
      expect(queries().every((q) => !q.includes("UNION{"))).toBe(true);
    }
  });
});

describe("many addresses and query limits", () => {
  test("a list asks one address and the number of addresses per monument, not all of them", async () => {
    const page = table([{ k: "totaal", a: "1" }, { k: "nr", a: "532233" }]);
    const facts = table([
      { nr: "532233", k: "status", a: RM },
      { nr: "532233", k: "eenAdres", a: "Dam|1|1012JS|Amsterdam||", b: "513" },
    ]);
    const r = await call("rce_search", { provincie: "Utrecht" }, { register: (q) => (q.includes('"totaal"') ? page : facts) });
    expect((r.rows as Obj[])[0]).toMatchObject({ adres: "Dam 1, 1012JS Amsterdam", meerAdressen: 512 });
    expect(queries()[1]).toContain("COUNT(DISTINCT ?key)");
  });

  test("one monument: the first addresses and the total", async () => {
    const some = Array.from({ length: 20 }, (_, i) => ({ nr: "532233", k: "adres", a: "Dam", b: String(i + 1) }));
    const rows = table([{ nr: "532233", k: "status", a: RM }, ...some, { nr: "532233", k: "aantalAdressen", a: "513" }]);
    const r = await call("rce_monument", { nummer: "532233" }, { register: () => rows });
    expect(monuments(r)[0]).toMatchObject({ aantalAdressen: 513 });
    expect(monuments(r)[0]?.adressen).toHaveLength(20);
    expect(queries()[0]).toMatch(/ORDER BY \?a STRLEN\(\?b\) \?b[^}]* LIMIT 20/);
  });

  /** As many rows as the query's own LIMIT allows: there may be more. */
  const full: Fake = {
    register: (q) => {
      const limit = Number(/LIMIT (\d+)$/.exec(q)?.[1]);
      return table(Array.from({ length: limit }, (_, i) => ({ nr: String(i + 1), k: "status", a: RM, n: "1" })));
    },
  };

  test.each<[string, Obj, string]>([
    ["rce_monument", { nummer: "1" }, "register page"],
    ["rce_search", { provincie: "Utrecht" }, "narrow the filters"],
    ["rce_count", { provincie: "Utrecht" }, "Add a filter"],
  ])("%s: an answer as long as its LIMIT is an error, never cut facts", async (name, input, advice) => {
    const e = await fails(name, input, full);
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toContain("incomplete");
    expect(e.hint).toContain(advice);
  });
});

test("the provinces and the ones without a province add up to the total", async () => {
  const P = "http://standaarden.overheid.nl/owms/terms/";
  const rows = table([
    { k: "rij", a: `${P}Fryslan`, n: "3" },
    { k: "rij", a: `${P}Utrecht_(provincie)`, n: "5" },
    { k: "rij", n: "1" },
    { k: "totaal", n: "9" },
  ]);
  const r = await call("rce_count", {}, { register: () => rows });
  const sum = (r.rows as Obj[]).reduce((n, x) => n + Number(x.aantal), 0);
  expect(sum + Number(r.zonderProvincie)).toBe(r.totaal as number);
  expect((r.rows as Obj[]).map((x) => x.naam)).toEqual(["Utrecht", "Friesland"]);
});

// 18883 is on four subjects in the register, only one of which is the monument (with a status)
test.each<[string, Obj]>([
  ["rce_monument", { nummer: "18883" }],
  ["rce_search", { provincie: "Utrecht" }],
])("%s: a number is looked up on the subject with a status, without a LIMIT that drops monuments", async (name, input) => {
  const page = table([{ k: "totaal", a: "1" }, { k: "nr", a: "18883" }]);
  await call(name, input, { register: (q) => (q.includes('"totaal"') ? page : undefined) });
  const lookup = /SELECT DISTINCT \?s \?nr WHERE \{[^{}]*\{[^{}]*\}[^{}]*\}( LIMIT \d+)?/.exec(queries().find((q) => q.includes("VALUES ?nr")) ?? "");
  expect(lookup?.[0]).toContain("ceo:heeftJuridischeStatus");
  expect(lookup?.[1]).toBeUndefined();
});

/** The rules that live in the query text: an offline register cannot show their effect, so the text is checked. */
describe("rules of every register query", () => {
  const PROTECTED = /\?s ceo:heeftJuridischeStatus rm:b2d9a59a-fe1e-4552-9a05-3c2acddff864 \./g;
  const times = (q: string, re: RegExp) => q.match(re)?.length ?? 0;
  const page = table([{ k: "rij", a: "Enschede", n: "1" }, { k: "totaal", a: "1", n: "1" }, { k: "nr", a: "1" }]);
  const fake: Fake = { register: (q) => (q.includes('"totaal"') ? page : undefined) };
  const at = { response: { numFound: 1, docs: [{ type: "adres", weergavenaam: "Dam 9, 1012JS Amsterdam", centroide_ll: "POINT(4.894385 52.372729)" }] } };
  const near: Fake = { pdok: () => at, register: (q) => (q.includes("geof:sfWithin") ? table([{ nr: "1", a: "POINT(4.894385 52.372729)" }]) : undefined) };

  /** Every query of a search, a radius search, a count per gemeente and a monument lookup. */
  async function allQueries(): Promise<{ filtered: string[]; all: string[] }> {
    const filtered: string[] = [];
    const all: string[] = [];
    const runs: [string, Obj, Fake][] = [
      ["rce_search", { gemeente: "Enschede", architect: "Cuypers" }, fake],
      ["rce_search", { gemeente: "Enschede", bij: "Dam 9 Amsterdam" }, near],
      ["rce_count", { gemeente: "Enschede", per: "gemeente", architect: "Cuypers" }, fake],
      ["rce_monument", { nummer: "1" }, fake],
    ];
    for (const [name, input, f] of runs) {
      await call(name, input, f);
      for (const q of queries()) {
        all.push(q);
        if (q.includes("?gm") && !q.endsWith("LIMIT 2000")) filtered.push(q);
      }
    }
    return { filtered, all };
  }

  test("only protected monuments are searched and counted, in every part of the query", async () => {
    const { filtered } = await allQueries();
    // search: total, architects, page; radius: the box; count: rows, total, without gemeente, architects
    expect(filtered.map((q) => times(q, PROTECTED))).toEqual([3, 1, 4]);
    for (const q of filtered) expect(times(q, PROTECTED)).toBe(times(q, /VALUES \?gm/g));
  });

  test("the register repeats triples: every count and every list of numbers is DISTINCT", async () => {
    for (const q of (await allQueries()).all) {
      expect(q).not.toMatch(/COUNT\((?!DISTINCT )/);
      expect(q).not.toMatch(/SELECT (\?s )?\?nr WHERE/);
    }
  });

  test("every string function takes STR(), so a value that is no string cannot fail the query", async () => {
    await call("rce_count", { architect: "Cuypers", tekst: "art" }, fake);
    for (const q of [...queries(), ...(await allQueries()).all]) expect(q).not.toMatch(/(CONTAINS|LCASE|REGEX|SUBSTR|STRSTARTS)\(\?/);
  });

  test("gemeente is only ever read from the registration that holds the current one", async () => {
    const { all } = await allQueries();
    const uses = all.flatMap((q) => q.match(/\S*ceo:gemeentenaam/g) ?? []);
    expect(uses.length).toBeGreaterThan(5);
    expect(new Set(uses)).toEqual(new Set(["ceo:heeftBasisregistratieRelatie/ceo:gemeentenaam"]));
  });

  test("values the register itself gave are escaped too", async () => {
    const odd = 'Odd" } x\\';
    const list = (q: string) => (q.includes("ceo:gemeentenaam ?a } LIMIT 2000") ? table([{ a: odd }]) : q.includes('"totaal"') ? page : undefined);
    await call("rce_count", { gemeente: odd }, { register: list });
    expect(queries()[1]).toContain('VALUES ?gm { "Odd\\" } x\\\\" }');
    const box = table([{ nr: '1" }', a: "POINT(4.894385 52.372729)" }]);
    await call("rce_search", { bij: "Dam 9 Amsterdam" }, { pdok: () => at, register: (q) => (q.includes("geof:sfWithin") ? box : undefined) });
    expect(queries()[1]).toContain('VALUES ?nr { "1\\" }" }');
  });
});

test("an address whose only monument is not protected is not reported as one", async () => {
  const doc = { type: "adres", weergavenaam: "Dam 9, 1012JS Amsterdam", huisnummer: 9, postcode: "1012JS", straatnaam: "Dam", woonplaatsnaam: "Amsterdam" };
  const found = table([{ nr: "1", k: "adres", a: "Dam", b: "9", c: "1012JS", d: "Amsterdam" }]);
  const gone = table([{ nr: "1", k: "status", a: "https://data.cultureelerfgoed.nl/term/id/rn/2/3e79bb7c-b459-4998-a9ed-78d91d069227" }]);
  const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, { pdok: () => ({ response: { numFound: 1, docs: [doc] } }), register: (q) => (q.includes('("adres" AS ?k) ?a') ? found : gone) });
  expect(r.rijksmonument).toBe(false);
  expect(r.melding).toContain("NOT protected");
});

test("an address whose only monument is not protected also gets the near ones without an address", async () => {
  const doc = { type: "adres", weergavenaam: "Dam 9, 1012JS Amsterdam", huisnummer: 9, postcode: "1012JS", straatnaam: "Dam", woonplaatsnaam: "Amsterdam", centroide_ll: "POINT(4.894385 52.372729)" };
  const register = (q: string) => {
    if (q.includes('("adres" AS ?k) ?a')) return table([{ nr: "1", k: "adres", a: "Dam", b: "9", c: "1012JS", d: "Amsterdam" }]);
    if (q.includes("geof:sfWithin")) return table([{ nr: "4296", a: "POINT(4.894385 52.373062)" }]);
    if (q.includes('("eenAdres" AS ?k)')) return table([{ nr: "4296", k: "status", a: RM }]);
    return table([{ nr: "1", k: "status", a: "https://data.cultureelerfgoed.nl/term/id/rn/2/3e79bb7c-b459-4998-a9ed-78d91d069227" }]);
  };
  const r = await call("rce_monument", { adres: "Dam 9 Amsterdam" }, { pdok: () => ({ response: { numFound: 1, docs: [doc] } }), register });
  expect(r.rijksmonument).toBe(false);
  expect((r.kandidaten as Obj[]).map((k) => k.nummer)).toEqual(["4296"]);
  expect(r.melding).toContain("NOT protected");
  expect(r.melding).toContain("kandidaten");
});
