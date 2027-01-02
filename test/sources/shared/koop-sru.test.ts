/** Shared KOOP SRU helpers (src/sources/shared/koop-sru.ts): CQL, URLs, diagnostics, facets, publication hosts. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import {
  cqlQuote,
  fetchKoopSru,
  isPublicationHost,
  KOOP_SRU,
  KOOP_SRU_THROTTLE,
  koopSruUrl,
  numberOfRecords,
  parseFacets,
  splitRecords,
  SRU_MAX_RECORDS,
  sruDiagnostic,
  tagReader,
  termTokens,
} from "../../../src/sources/shared/koop-sru.ts";
import { runTest, text } from "../../support/effect.ts";

const NS = 'xmlns:sru="http://docs.oasis-open.org/ns/search-ws/sruResponse" xmlns:facet="http://docs.oasis-open.org/ns/search-ws/facetedResults"';

function facetXml(index: string, terms: [string, number][]): string {
  const t = terms.map(([term, n]) => `<facet:term><facet:actualTerm>${term}</facet:actualTerm><facet:query>x</facet:query><facet:count>${n}</facet:count></facet:term>`);
  return `<facet:facet><facet:index>${index}</facet:index><facet:terms>${t.join("")}</facet:terms></facet:facet>`;
}

describe("cqlQuote", () => {
  test.each([
    ["plain", '"plain"'],
    ['say "hi"', '"say \\"hi\\""'],
    ["trailing\\", '"trailing "'],
    ['a\\"b', '"a \\"b"'],
    ["x\\\\", '"x  "'],
    ["", '""'],
  ])("%j → %s", (v, want) => {
    expect(cqlQuote(v)).toBe(want);
  });
});

describe("termTokens", () => {
  test.each([
    ['"vaste lasten" mantelzorg', ["vaste lasten", "mantelzorg"]],
    ["stikstof", ["stikstof"]],
    ["a  b\tc", ["a", "b", "c"]],
    ['"  "', []],
    ["  ", []],
  ])("%j", (term, want) => {
    expect(termTokens(term)).toEqual(want);
  });
});

describe("sruDiagnostic", () => {
  test.each([
    { name: "diag: prefix", xml: "<sru:diagnostics><diag:diagnostic><diag:uri>x</diag:uri><diag:message>Unsupported index</diag:message></diag:diagnostic></sru:diagnostics>", want: "Unsupported index" },
    { name: "ns3: prefix", xml: "<ns3:diagnostic><ns3:uri>x</ns3:uri><ns3:message>mismatched &amp; input</ns3:message></ns3:diagnostic>", want: "mismatched & input" },
    { name: "no prefix", xml: "<diagnostic><message>boom</message></diagnostic>", want: "boom" },
    { name: "none", xml: `<sru:searchRetrieveResponse ${NS}><sru:numberOfRecords>3</sru:numberOfRecords></sru:searchRetrieveResponse>`, want: null },
  ])("$name", ({ xml, want }) => {
    expect(sruDiagnostic(xml)).toBe(want);
  });
});

test("sruDiagnostic: the first message after a diagnostic", () => {
  expect(sruDiagnostic("<message>a</message><diagnostic><uri>x</uri></diagnostic><diagnostic><d:message>b</d:message></diagnostic>")).toBe("b");
  expect(sruDiagnostic("<message>a</message><diagnostic>")).toBeNull();
  expect(sruDiagnostic("<diagnostic>".repeat(200_000))).toBeNull();
});

describe("response splitting", () => {
  const xml = "<sru:numberOfRecords>42</sru:numberOfRecords><sru:record>a</sru:record><sru:record>b</sru:record>";
  test("numberOfRecords and splitRecords", () => {
    expect(numberOfRecords(xml)).toBe(42);
    expect(numberOfRecords("<x/>")).toBeNaN();
    expect(splitRecords(xml)).toEqual(["a</sru:record>", "b</sru:record>"]);
    expect(splitRecords("<x/>")).toEqual([]);
  });
  test("tagReader: all, first, entities, attributes", () => {
    const r = tagReader(["dcterms:title", "dcterms:creator"] as const);
    const x = '<dcterms:title xml:lang="nl"> A &amp; B </dcterms:title><dcterms:title>C</dcterms:title>';
    expect(r.all(x, "dcterms:title")).toEqual(["A & B", "C"]);
    expect(r.first(x, "dcterms:title")).toBe("A & B");
    expect(r.first(x, "dcterms:creator")).toBeNull();
  });
  test("tagReader: tags that are never closed give no text", () => {
    const r = tagReader(["dcterms:title"] as const);
    expect(r.all("<dcterms:title>a</dcterms:title><dcterms:title x><dcterms:title>b", "dcterms:title")).toEqual(["a"]);
    for (const open of ["<dcterms:title>", "<dcterms:title "]) expect(r.all(`${open.repeat(200_000)}>`, "dcterms:title")).toEqual([]);
  });
});

describe("parseFacets", () => {
  test("two facets with counts, entities decoded", () => {
    const xml = `<sru:facetedResults>${facetXml("dt.creator", [["Amsterdam", 12], ["Den Haag &amp; Co", 3]])}${facetXml("w.activiteit", [["bouwen", 7]])}</sru:facetedResults>`;
    expect(parseFacets(xml)).toEqual([
      { index: "dt.creator", terms: [{ term: "Amsterdam", count: 12 }, { term: "Den Haag & Co", count: 3 }] },
      { index: "w.activiteit", terms: [{ term: "bouwen", count: 7 }] },
    ]);
  });
  test("another prefix, an empty facet, and no facets at all", () => {
    const xml = "<f:facet><f:index>x</f:index><f:terms><f:term><f:actualTerm>a</f:actualTerm><f:count>1</f:count></f:term></f:terms></f:facet><f:facet><f:index>y</f:index><f:terms></f:terms></f:facet>";
    expect(parseFacets(xml)).toEqual([{ index: "x", terms: [{ term: "a", count: 1 }] }, { index: "y", terms: [] }]);
    expect(parseFacets("<sru:numberOfRecords>1</sru:numberOfRecords>")).toEqual([]);
  });
  test("facets and terms that are never closed", () => {
    const first = facetXml("x", [["a", 1]]);
    expect(parseFacets(`${first}<facet:facet><facet:index>y</facet:index>`)).toEqual([{ index: "x", terms: [{ term: "a", count: 1 }] }]);
    expect(parseFacets(`${first}${"<facet:facet>".repeat(200_000)}`)).toHaveLength(1);
    expect(parseFacets(`<facet><index>x</index>${"<term>".repeat(200_000)}</facet>`)).toEqual([{ index: "x", terms: [] }]);
  });
});

describe("koopSruUrl", () => {
  const params = (url: string): URLSearchParams => new URL(url).searchParams;
  test("searchRetrieve version 2.0, records, no facets", () => {
    const url = koopSruUrl({ cql: 'a=="b c"', max: 25, start: 3 });
    expect(url.startsWith(`${KOOP_SRU}?`)).toBe(true);
    const p = params(url);
    expect(Object.fromEntries(p)).toEqual({ operation: "searchRetrieve", version: "2.0", query: 'a=="b c"', maximumRecords: "25", startRecord: "3" });
  });
  test("maximumRecords=0 with facetLimit in `limit:index` form", () => {
    const p = params(koopSruUrl({ cql: "x", max: 0, start: 1, facets: [{ index: "dt.creator", limit: 20 }, { index: "w.activiteit", limit: 10 }] }));
    expect(p.get("maximumRecords")).toBe("0");
    expect(p.get("facetLimit")).toBe("20:dt.creator,10:w.activiteit");
  });
  test("max is capped; empty facets add no parameter", () => {
    const p = params(koopSruUrl({ cql: "x", max: 5000, start: 1, facets: [] }));
    expect(p.get("maximumRecords")).toBe(String(SRU_MAX_RECORDS));
    expect(p.has("facetLimit")).toBe(false);
  });
});

describe("isPublicationHost", () => {
  test.each([
    ["https://repository.overheid.nl/frbr/officielepublicaties/kst/1/x.xml", true],
    ["https://zoek.officielebekendmakingen.nl/kst-1.html", true],
    ["http://repository.overheid.nl/x.xml", false],
    ["https://repository.overheid.nl.evil.test/x.xml", false],
    ["https://evil.test/repository.overheid.nl", false],
    ["not a url", false],
  ])("%s → %p", (url, want) => {
    expect(isPublicationHost(url)).toBe(want);
  });
});

describe("fetchKoopSru", () => {
  test("returns the XML; a diagnostic is a ToolInputError with the caller's label and hint", async () => {
    const ok = "<sru:numberOfRecords>1</sru:numberOfRecords>";
    const bad = "<diag:diagnostic><diag:message>Unsupported index</diag:message></diag:diagnostic>";
    const route = (url: URL): Response | undefined => (url.searchParams.get("query") === "bad" ? text(bad) : text(ok));
    const caller = { source: "testsrc", breakerKey: "testsrc-sru", label: "test search" };
    const [xml, err] = await runTest(
      Effect.gen(function* () {
        return [yield* fetchKoopSru(caller, `${KOOP_SRU}?query=ok`, "hint"), yield* Effect.flip(fetchKoopSru(caller, `${KOOP_SRU}?query=bad`, "try this"))] as const;
      }),
      { route },
    );
    expect(xml).toBe(ok);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toBe("test search rejected the query: Unsupported index");
    expect((err as ToolInputError).hint).toBe("try this");
  });
  test("one shared throttle key", () => {
    expect(KOOP_SRU_THROTTLE).toEqual({ key: "koop-sru", perSecond: 5 });
  });
});
