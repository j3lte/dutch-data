import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { dayOfIso } from "../../../src/sources/raad/day.ts";
import { orgTypeOf, pdfLink } from "../../../src/sources/raad/ids.ts";
import { checkQuery, searchUrl, shapePage, toRow, type SearchInput } from "../../../src/sources/raad/search.ts";
import { fixture, type Obj } from "./support.ts";

function refused(f: () => void): ToolInputError {
  try {
    f();
  } catch (e) {
    if (e instanceof ToolInputError) return e;
    throw e;
  }
  throw new Error("expected a ToolInputError");
}

describe("checkQuery", () => {
  test.each([
    ["warmtenet", true],
    ["warmtenet utrecht", true],
    ['"sociale huurwoningen"', true],
    ['"een twee drie vier vijf"', true],
    ['woningbouw "sociale huur" houten', true],
    ["kosten/baten", true],
  ])("%s is accepted", (q) => {
    expect(() => checkQuery(q)).not.toThrow();
  });

  test.each([
    ['"motie vreemd"~5', "proximity"],
    ['"motie vreemd" ~ 10', "proximity"],
    ['"motie vreemd aan de orde van de dag"', "8 words"],
    ['"een twee drie vier vijf zes"', "6 words"],
    ['stikstof "een twee drie vier vijf zes zeven"', "7 words"],
  ])("%s is refused: %s", (q, what) => {
    const e = refused(() => checkQuery(q));
    expect(e.message).toContain("zoek");
    expect(e.message + (e.hint ?? "")).toContain(what.startsWith("proximity") ? "~N" : what);
  });
});

describe("dates are Europe/Amsterdam days", () => {
  test.each([
    ["2026-12-03T23:30:00Z", "2026-12-04"],
    ["2026-12-03T22:59:59Z", "2026-12-03"],
    ["2026-07-14T22:30:00Z", "2026-07-15"],
    ["2026-07-14T21:59:00Z", "2026-07-14"],
    ["2026-12-01T00:00:00Z", "2026-12-01"],
    [undefined, null],
    ["", null],
    ["not a date", null],
  ])("%s -> %s", (iso, day) => {
    expect(dayOfIso(iso)).toBe(day);
  });
});

describe("ids", () => {
  test.each([
    ["document:ibabs:gemeente:utrecht:abc", "gemeente"],
    ["motion:ibabs:gemeente:houten:abc", "gemeente"],
    ["meeting:gemeenteoplossingen:provincie:provincie-utrecht:12", "provincie"],
    ["document:notubiz:waterschap:aa-en-maas:1", "waterschap"],
    ["document:notubiz:verzameling:x:1", null],
    ["garbage", null],
  ])("orgType of %s", (id, type) => {
    expect(orgTypeOf(id)).toBe(type);
  });

  test("the pdf link is the stable API path with the id URL-encoded", () => {
    expect(pdfLink("document:ibabs:gemeente:utrecht:c6a97ddf")).toBe("https://openbesluitvorming.nl/api/entities/document%3Aibabs%3Agemeente%3Autrecht%3Ac6a97ddf/pdf");
  });
});

describe("toRow", () => {
  const hit = fixture<{ results: Obj[] }>("search-document.json").results[0] as Obj;

  test("a document: Dutch kind, org type from the id, Amsterdam day, plain fragment, stable pdf link", () => {
    const row = toRow(hit);
    expect(row).toEqual({
      id: "document:ibabs:gemeente:utrecht:c6a97ddf-4e5b-4dfd-b54b-7afaecfcdfd4",
      soort: "document",
      organisatie: "Utrecht",
      orgType: "gemeente",
      datum: "2026-12-03",
      titel: "Agendabundel",
      fragment: expect.stringContaining("regionale warmtenet"),
      pagina: 9,
      paginas: 40,
      pdf: "https://openbesluitvorming.nl/api/entities/document%3Aibabs%3Agemeente%3Autrecht%3Ac6a97ddf-4e5b-4dfd-b54b-7afaecfcdfd4/pdf",
    });
    expect(String(row.fragment)).not.toContain("<b>");
    expect(String(row.pdf)).not.toContain("your-objectstorage");
  });

  test("a motion has no fragment (its summary is concatenated field text)", () => {
    const motion = fixture<{ results: Obj[] }>("search-motion.json").results[0] as Obj;
    const row = toRow(motion);
    expect(row.soort).toBe("motie");
    expect(row.fragment).toBeNull();
    expect(row.pdf).toBeNull();
    expect(row.pagina).toBeNull();
    expect(row.paginas).toBeNull();
  });

  test("a recording hit is a meeting with the spoken fragment", () => {
    const rec = fixture<{ results: Obj[] }>("search-recording.json").results[0] as Obj;
    const row = toRow(rec);
    expect(row.soort).toBe("vergadering");
    expect(row.fragment).toContain("stikstof");
    expect(row.pdf).toBeNull();
  });

  test("a hit without a date or title keeps its keys, null", () => {
    const row = toRow({ entityId: "meeting:notubiz:gemeente:putten:1", entityType: "Meeting" });
    expect(row).toEqual({ id: "meeting:notubiz:gemeente:putten:1", soort: "vergadering", organisatie: null, orgType: "gemeente", datum: null, titel: null, fragment: null, pagina: null, paginas: null, pdf: null });
  });

  test("the fragment is cut at 240 characters", () => {
    const row = toRow({ entityId: "document:ibabs:gemeente:x:1", entityType: "Document", summary: `${"woord ".repeat(100)}` });
    expect(String(row.fragment).length).toBe(240);
    expect(String(row.fragment).endsWith("…")).toBe(true);
  });

  test("a document without a download URL has no pdf link", () => {
    expect(toRow({ entityId: "document:ibabs:gemeente:x:1", entityType: "Document" }).pdf).toBeNull();
  });
});

describe("shapePage", () => {
  test("the approximate total keeps what is reachable and the partial-indexing numbers", () => {
    const page = shapePage(fixture("search-document.json"));
    expect(page).toMatchObject({ totaal: 981, schatting: true, bereikbaar: 23, meer: true, gedeeltelijk: { paginas: 40, van: 220 } });
    expect(page.rows).toHaveLength(5);
  });

  test("an exact total", () => {
    const page = shapePage(fixture("search-motion.json"));
    expect(page).toMatchObject({ totaal: 25, schatting: false, bereikbaar: 25, gedeeltelijk: null });
  });

  test("an empty or odd answer does not throw", () => {
    expect(shapePage({})).toEqual({ totaal: 0, schatting: false, bereikbaar: 0, meer: false, rows: [], gedeeltelijk: null });
    expect(shapePage(null).rows).toEqual([]);
  });
});

describe("searchUrl", () => {
  const base: SearchInput = { sorteer: "nieuw", limit: 20 };

  test.each([
    [{ zoek: "warmtenet" }, "utrecht", "https://openbesluitvorming.nl/api/search?query=warmtenet&organization=utrecht&sort=date_desc&limit=20"],
    [{ zoek: "a b", soort: "motie", sorteer: "oud" }, undefined, "https://openbesluitvorming.nl/api/search?query=a+b&entityType=Motion&sort=date_asc&limit=20"],
    [{ soort: "opname", sorteer: "relevantie", van: "2026-01-01", tot: "2026-01-31", offset: 40, limit: 5 }, "putten", "https://openbesluitvorming.nl/api/search?organization=putten&entityType=Recording&sort=relevance&dateFrom=2026-01-01&dateTo=2026-01-31&offset=40&limit=5"],
    [{ soort: "vergadering" }, "x", "https://openbesluitvorming.nl/api/search?organization=x&entityType=Meeting&sort=date_desc&limit=20"],
    [{ soort: "document", offset: 0 }, "x", "https://openbesluitvorming.nl/api/search?organization=x&entityType=Document&sort=date_desc&limit=20"],
  ] as const)("%j with %s", (over, key, url) => {
    expect(searchUrl({ ...base, ...over } as SearchInput, key)).toBe(url);
  });
});
