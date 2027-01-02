import { describe, expect, test } from "bun:test";
import { Effect, type Duration } from "effect";
import { TestClock } from "effect/testing";
import { drive, json, runTest, text, world } from "../../support/effect.ts";
import { API, FACETS, SEARCH, call, callE, fails, reader, tool, viaRunner, wooRoute, type Obj } from "./helpers.ts";

/** The query of the n-th search request (the facet list excluded). */
function params(): URLSearchParams[] {
  return world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.pathname === `${API}/zoek`)
    .map((u) => u.searchParams);
}

function searches(): URLSearchParams[] {
  return params().filter((p) => [...p.keys()].join() !== "aantalResultaten");
}

const rows = (out: Obj) => out.documenten as Obj[];
const notes = (out: Obj) => ((out.notes as string[] | undefined) ?? []).join(" ");

describe("woo_search", () => {
  test("rows: uniform keys, id without version, plain fragment, link", async () => {
    const out = await call("woo_search", { zoek: "warmtenet" });
    expect(out.totaal).toBe(SEARCH.totaal);
    expect(out.getoond).toBe(3);
    for (const r of rows(out)) expect(Object.keys(r)).toEqual(["id", "titel", "publisher", "datum", "aanbieder", "fragment", "link"]);
    const [first, second, third] = rows(out);
    expect(first).toMatchObject({ id: "5d2eaf08-a43f-4916-8ecd-367bbef99acb", publisher: "ministerie van Economische Zaken en Klimaat", datum: "2026-12-17", link: "https://open.overheid.nl/documenten/5d2eaf08-a43f-4916-8ecd-367bbef99acb" });
    expect(first!.fragment).toContain("Gebruikers warmtenet betalen");
    expect(first!.fragment).not.toContain("<b>");
    expect(second!.fragment).toBeNull();
    expect(third!.id).toBe("oep-c42d90f9cbf5cce98fae9cea504461b322986ca5");
    // one request: no filter names, so no facet list
    expect(world().calls).toHaveLength(1);
  });

  test.each([
    [1, "10"],
    [10, "10"],
    [11, "20"],
    [20, "20"],
    [21, "50"],
    [50, "50"],
  ])("limit %p asks a page of %s", async (limit, page) => {
    const out = await call("woo_search", { zoek: "warmtenet", limit });
    expect(searches()[0]!.get("aantalResultaten")).toBe(page);
    expect(out.getoond).toBe(Math.min(limit, 3));
  });

  test("offset is upstream's start; volgende is the next offset", async () => {
    const out = await call("woo_search", { zoek: "warmtenet", limit: 2, offset: 40 });
    expect(searches()[0]!.get("start")).toBe("40");
    expect(out.volgende).toBe(42);
    expect((await call("woo_search", { zoek: "warmtenet", offset: SEARCH.totaal - 3 })).volgende).toBeUndefined();
  });

  test("an offset past the end is said", async () => {
    const out = await call("woo_search", { zoek: "warmtenet", offset: 90_000 }, { search: () => json({ ...SEARCH, resultaten: [] }) });
    expect(notes(out)).toContain("past the end");
  });

  test("dates go upstream as dd-mm-yyyy", async () => {
    await call("woo_search", { van: "2026-01-05", tot: "2026-12-31" });
    expect(searches()[0]!.get("publicatiedatumVan")).toBe("05-01-2026");
    expect(searches()[0]!.get("publicatiedatumTot")).toBe("31-12-2026");
  });

  // open.overheid.nl's search index holds the date of what it indexed up to 1 July 2024 one day early, and filters on that
  test.each([
    ["2023-08-25", "24-08-2023"],
    ["2023-01-01", "31-12-2022"],
    ["2024-07-01", "30-06-2024"],
  ])("van %s is searched from a day earlier, and said", async (van, upstream) => {
    const out = await call("woo_search", { van, tot: van });
    expect(searches()[0]!.get("publicatiedatumVan")).toBe(upstream);
    expect(searches()[0]!.get("publicatiedatumTot")).toBe(van.split("-").reverse().join("-"));
    expect(notes(out)).toContain("one day early");
    expect(notes(out)).toContain("day before van");
  });

  test("groepeerOp counts the same widened period, and says so", async () => {
    const out = await call("woo_search", { van: "2023-01-01", tot: "2023-12-31", groepeerOp: "soort" });
    expect(searches()[0]!.get("publicatiedatumVan")).toBe("31-12-2022");
    expect(notes(out)).toContain("day before van");
  });

  test("a van after the shift is sent as it is, without a note", async () => {
    const out = await call("woo_search", { van: "2024-07-02" });
    expect(searches()[0]!.get("publicatiedatumVan")).toBe("02-07-2024");
    expect(notes(out)).not.toContain("one day early");
  });

  test("only tot before the shift: nothing to widen, the extra day is said", async () => {
    const out = await call("woo_search", { tot: "2023-12-31" });
    expect(searches()[0]!.get("publicatiedatumVan")).toBeNull();
    expect(notes(out)).toContain("day after tot");
    expect(notes(out)).not.toContain("day before van");
  });

  test.each([
    ["2023-08-24", "2023-08-25T07:19:18.585Z", true],
    ["2024-06-30", "2024-07-01T09:42:36.95Z", true],
    ["2024-07-02", "2024-07-02T14:11:16.282Z", false],
    // indexed again since: the search has the record's own date
    ["2023-08-25", "2025-06-23T18:24:46.905Z", false],
  ])("a row dated %s, changed %s: date doubt said %p", async (openbaarmakingsdatum, mutatiedatumtijd, said) => {
    const hit = { document: { id: "x", openbaarmakingsdatum, mutatiedatumtijd } };
    const out = await call("woo_search", { zoek: "wolf" }, { search: () => json({ totaal: 1, resultaten: [hit], filters: {} }) });
    expect(notes(out).includes("one day early")).toBe(said);
    expect(Object.keys(rows(out)[0]!)).not.toContain("mutatiedatumtijd");
    expect(rows(out)[0]!.datum).toBe(openbaarmakingsdatum);
  });

  test("a row without a date has no date to doubt", async () => {
    const out = await call("woo_search", { zoek: "wolf" }, { search: () => json({ totaal: 1, resultaten: [{ document: { id: "x" } }], filters: {} }) });
    expect(notes(out)).not.toContain("one day early");
  });

  test("a date that is no calendar day, or van after tot, is input to fix", async () => {
    expect((await viaRunnerText({ van: "2026-02-30" })).isError).toBe(true);
    expect((await fails("woo_search", { van: "2026-02-02", tot: "2026-01-01" })).message).toContain("after");
  });

  test("relevance with zoek, newest first without, sorteer decides otherwise", async () => {
    await call("woo_search", { zoek: "warmtenet" });
    expect(searches()[0]!.get("sort")).toBeNull();
    await call("woo_search", {});
    expect(searches()[0]!.get("sort")).toBe("publicatiedatum");
    await call("woo_search", { zoek: "warmtenet", sorteer: "nieuw" });
    expect(searches()[0]!.get("sort")).toBe("publicatiedatum");
  });

  test("filter names resolve against the facet list and are reported", async () => {
    const out = await call("woo_search", { organisatie: "Utrecht", categorie: "woo-besluiten" });
    const q = searches()[0]!;
    expect(q.getAll("organisatie")).toEqual(["gemeente Utrecht"]);
    expect(q.getAll("informatiecategorie")).toEqual(["Woo-verzoeken", "Woo-verzoeken en -besluiten"]);
    expect(out.gefilterd).toEqual({ organisatie: ["gemeente Utrecht"], categorie: ["Woo-verzoeken", "Woo-verzoeken en -besluiten"] });
    expect(notes(out)).toContain("provincie Utrecht");
  });

  // upstream splits a filter value on a comma (totaal 0) unless the comma is encoded twice
  test("a comma in a filter value is encoded twice", async () => {
    const out = await call("woo_search", { organisatie: "OCW" });
    expect(searches()[0]!.getAll("organisatie")).toEqual(["ministerie van Onderwijs%2C Cultuur en Wetenschap"]);
    expect(world().calls.at(-1)!.url).toContain("Onderwijs%252C+Cultuur");
    expect(out.gefilterd).toEqual({ organisatie: ["ministerie van Onderwijs, Cultuur en Wetenschap"] });
  });

  test("a plus and a percent sign in a filter value are encoded twice", async () => {
    const facets = { totaal: 3, resultaten: [], filters: { organisatie: [{ naam: "Fonds 100% voor Podiumkunsten+", aantal: 3 }] } };
    await call("woo_search", { organisatie: "Fonds 100% voor Podiumkunsten+" }, { search: (p) => ([...p.keys()].join() === "aantalResultaten" ? json(facets) : undefined) });
    expect(searches()[0]!.getAll("organisatie")).toEqual(["Fonds 100%25 voor Podiumkunsten%2B"]);
  });

  test("zoek is sent composed (NFC)", async () => {
    await call("woo_search", { zoek: "financie\u0308n" });
    expect(searches()[0]!.get("zoektekst")).toBe("financi\u00ebn");
  });

  const WOO_SOORT = "beslissing op Wob-/Woo-verzoek";

  test("a Woo category filter names the document type that finds more", async () => {
    const out = await call("woo_search", { categorie: "Woo-besluiten" });
    expect(notes(out)).toContain(`soort "${WOO_SOORT}"`);
    expect(notes(await call("woo_search", { categorie: "Woo-besluiten", groepeerOp: "soort" }))).toContain(`soort "${WOO_SOORT}"`);
    expect(notes(await call("woo_search", { categorie: "convenanten" }))).not.toContain(WOO_SOORT);
  });

  test("groepeerOp categorie says the counts are a lower bound", async () => {
    const out = await call("woo_search", { groepeerOp: "categorie" });
    expect(notes(out)).toContain("lower bound");
    expect(notes(out)).toContain(WOO_SOORT);
  });

  test("no hits without zoek: what to try", async () => {
    const none = () => json({ totaal: 0, resultaten: [], filters: {} });
    const out = await call("woo_search", { van: "2026-01-01" }, { search: none });
    expect(notes(out)).toContain("groepeerOp");
    expect(notes(await call("woo_search", { van: "2026-01-01", groepeerOp: "soort" }, { search: none }))).toContain("No match");
  });

  test.each([
    ["provincie Utrecht", "gemeente Utrecht"],
    ["provincie Groningen", "gemeente Groningen"],
    ["provincie Limburg", "waterschap Limburg"],
  ])("Provinciaal blad of %s sits under %s: said in both directions", async (province, under) => {
    const filters = { organisatie: [{ naam: "provincie Utrecht", aantal: 1 }, { naam: "provincie Groningen", aantal: 1 }, { naam: "provincie Limburg", aantal: 1 }, { naam: "gemeente Utrecht", aantal: 9 }, { naam: "gemeente Groningen", aantal: 9 }, { naam: "waterschap Limburg", aantal: 9 }] };
    const search = (p: URLSearchParams) => ([...p.keys()].join() === "aantalResultaten" ? json({ totaal: 30, resultaten: [], filters }) : undefined);
    const there = notes(await call("woo_search", { organisatie: province }, { search }));
    expect(there).toContain("Provinciaal blad");
    expect(there).toContain(under);
    const here = notes(await call("woo_search", { organisatie: under }, { search }));
    expect(here).toContain("Provinciaal blad");
    expect(here).toContain(province);
  });

  test("rows published by another body than the organisatie filter: said", async () => {
    const same = await call("woo_search", { organisatie: "ministerie van Economische Zaken en Klimaat", limit: 1 });
    expect(notes(same)).not.toContain("publisher");
    const other = await call("woo_search", { organisatie: "UWV" });
    expect(notes(other)).toContain("publisher");
  });

  test("groepeerOp thema with a thema filter: other themes are counted too", async () => {
    const out = await call("woo_search", { thema: "energie", groepeerOp: "thema" });
    expect(notes(out)).not.toContain("only the selected values");
    expect(notes(out)).toContain("overlap");
  });

  test("an unknown name never becomes a silent 0", async () => {
    const e = await fails("woo_search", { organisatie: "gemeente Atlantis Utrecht" });
    expect(e._tag).toBe("ToolInputError");
    expect(searches()).toHaveLength(0);
  });

  test("the preference note counts what tk, wetten and bekendmakingen read better, each document once", async () => {
    const out = await call("woo_search", { zoek: "warmtenet" });
    expect(notes(out)).toContain("1692 parliamentary papers");
    expect(notes(out)).toContain("tk_");
    // Staatsblad 34
    expect(notes(out)).toContain("34 in the Staatsblad");
    expect(notes(out)).toContain("wetten_");
    // Gemeenteblad 1143 + Provinciaal blad 56 + Staatscourant 48 + Tractatenblad and the rest
    expect(notes(out)).toContain("1251");
    expect(notes(out)).toContain("bekendmakingen_");
    // the category also holds decentral regulations, which wetten_* does not have
    expect(notes(out)).not.toContain("1075");
    expect(world().calls).toHaveLength(1);
  });

  test("no preference note when there is nothing of that kind", async () => {
    const out = await call("woo_search", { zoek: "x" }, { search: () => json({ totaal: 1, resultaten: [], filters: { informatiecategorie: [], documentsoort: [] } }) });
    expect(notes(out)).not.toContain("tk_");
  });

  test("no hits: how zoek matches", async () => {
    const out = await call("woo_search", { zoek: "qqq" }, { search: () => json({ totaal: 0, resultaten: [], filters: {} }) });
    expect(out.totaal).toBe(0);
    expect(rows(out)).toEqual([]);
    expect(notes(out)).toContain("all words");
    expect(notes(out)).toContain("not every government document is published here");
  });

  test("groepeerOp: counts from the facets of one request, most first", async () => {
    const out = await call("woo_search", { zoek: "warmtenet", groepeerOp: "categorie", top: 2 });
    expect(searches()).toHaveLength(1);
    expect(searches()[0]!.get("aantalResultaten")).toBe("10");
    expect(out.groepeerOp).toBe("categorie");
    expect(out.groepen).toEqual([
      { naam: "vergaderstukken Staten-Generaal", aantal: 1692 },
      { naam: "wetten en algemeen verbindende voorschriften", aantal: 1075 },
    ]);
    expect(out.documenten).toBeUndefined();
    expect(notes(out)).toContain("9 more");
  });

  test("groepeerOp organisatie shows 25 by default", async () => {
    const out = await call("woo_search", { groepeerOp: "organisatie" });
    expect(out.groepen).toHaveLength(25);
  });

  test("a search is cached", async () => {
    const twice = Effect.gen(function* () {
      yield* callE("woo_search", { zoek: "warmtenet" });
      yield* callE("woo_search", { zoek: "warmtenet", limit: 2 });
      yield* callE("woo_search", { zoek: "warmtenet" });
    });
    await runTest(drive(twice).pipe(Effect.provide(reader())), { route: wooRoute(), clock: "test" });
    expect(searches()).toHaveLength(2);
  });

  test("upstream error → isError", async () => {
    const r = await runTest(drive(viaRunner("woo_search", { zoek: "x" })), { route: () => text("kapot", 500), clock: "test" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("woo upstream error");
  });

  test("a stored answer stands in when the source is down, for an hour", async () => {
    let down = false;
    const route = wooRoute({ search: () => (down ? text("kapot", 503) : undefined) });
    const later = (minutes: Duration.Input) =>
      Effect.gen(function* () {
        down = false;
        yield* viaRunner("woo_search", { zoek: "warmtenet" });
        down = true;
        yield* TestClock.adjust(minutes);
        return yield* viaRunner("woo_search", { zoek: "warmtenet" });
      });
    const soon = await runTest(drive(later("30 minutes")), { route, clock: "test" });
    expect(soon.isError).toBeFalsy();
    expect(soon.text).toContain("warmtenet");
    expect((await runTest(drive(later("2 hours")), { route, clock: "test" })).isError).toBe(true);
  });

  test("the facet list stands in for longer: names still resolve when only it is old", async () => {
    let down = false;
    const route = wooRoute({ search: (p) => (down && [...p.keys()].join() === "aantalResultaten" ? text("kapot", 503) : undefined) });
    const program = Effect.gen(function* () {
      yield* viaRunner("woo_search", { organisatie: "rws" });
      down = true;
      yield* TestClock.adjust("2 days");
      return yield* viaRunner("woo_search", { organisatie: "rws" });
    });
    const r = await runTest(drive(program), { route, clock: "test" });
    expect(r.isError).toBeFalsy();
  });

  test("the documented examples decode; the default deadline is enough", async () => {
    await call("woo_search", { zoek: "warmte*", van: "2026-01-01", limit: 50, sorteer: "relevantie", thema: "energie", soort: "brief" });
    expect(tool("woo_search").deadlineSeconds).toBeUndefined();
    expect(FACETS.totaal).toBeGreaterThan(0);
  });
});

function viaRunnerText(input: Obj) {
  return runTest(drive(viaRunner("woo_search", input)), { route: wooRoute(), clock: "test" });
}
