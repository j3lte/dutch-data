import { describe, expect, test } from "bun:test";
import { conceptRef, literal, monumentNumber, textFilter, textTerms } from "../../../src/sources/rce/sparql.ts";

/** Reads a SPARQL "…" literal back as the server would: it must be one literal, closed only at its end. */
function readLiteral(s: string): string {
  const m = /^"((?:[^"\\\n\r]|\\["\\])*)"$/.exec(s);
  if (!m) throw new Error(`not a closed literal: ${s}`);
  return (m[1] as string).replace(/\\(["\\])/g, "$1");
}

describe("literal: hostile input stays inside one string literal", () => {
  const cases: [string, string, string][] = [
    ["quote", 'a" } INSERT DATA { <x> <y> "b', 'a" } INSERT DATA { <x> <y> "b'],
    ["backslash at the end", "abc\\", "abc\\"],
    ["backslash quote", 'a\\" . }', 'a\\" . }'],
    ["newlines and tab", "a\nb\r\nc\td", "a b  c d"],
    ["NUL, DEL, line separators", "a\u0000b\u007fc\u2028d\u2029e\u0085f", "a b c d e f"],
    ["unicode escape for a quote", "\\u0022 } #", "\\u0022 } #"],
    ["doubled unicode escape", "\\\\u0022\\U00000022", "\\\\u0022\\U00000022"],
    ["braces and comment", "} # { ?s ?p ?o", "} # { ?s ?p ?o"],
    ["regex syntax is plain text", ".*(a|b)$", ".*(a|b)$"],
    ["lone surrogate", "a\ud800b", "a\ufffdb"],
  ];
  test.each(cases)("%s", (_name, input, expected) => {
    expect(readLiteral(literal(input))).toBe(expected);
  });
});

test.each([
  ["518422", "518422"],
  [" 518 422 ", "518422"],
  ["518.422", "518422"],
  ["rijksmonument 518422", "518422"],
  ["nr. 9", "9"],
  ["0", undefined],
  ["12a", undefined],
  ['1" } #', undefined],
  ["", undefined],
  ["12345678", undefined],
  ["rijksmonumentnummer: 518422", "518422"],
  ["RM 518422", "518422"],
  ["rijksmonument nr. 518422", "518422"],
  ["monumentnr. 9", "9"],
])("monumentNumber(%p)", (input, expected) => {
  expect(monumentNumber(input)).toBe(expected);
});

test("conceptRef only takes a concept uuid", () => {
  expect(conceptRef("https://data.cultureelerfgoed.nl/term/id/rn/2/fea024ba-83a0-4418-afbe-3b7b4588797e")).toBe("rm:fea024ba-83a0-4418-afbe-3b7b4588797e");
  expect(conceptRef("https://data.cultureelerfgoed.nl/term/id/rn/2/x> } #")).toBeUndefined();
  expect(conceptRef("https://example.org/fea024ba-83a0-4418-afbe-3b7b4588797e")).toBeUndefined();
});

test.each<[string, string[]]>([
  ['  Art  Nouveau, "tegels" ', ["art", "nouveau", "tegels"]],
  ['"Art   Nouveau" tegels', ["art nouveau", "tegels"]],
  ["“art nouveau”", ["art nouveau"]],
  ['open "quote', ["open", "quote"]],
  ["P.J.H. Cuypers", ["p.j.h.", "cuypers"]],
  ["a b c d e f g h", ["a", "b", "c", "d", "e", "f", "g", "h"]],
  ["de grote kerk met de hoge toren in Delft", ["grote", "kerk", "hoge", "toren", "delft"]],
  ["toren Toren \"de toren\" toren", ["toren", "de toren"]],
  ["de van het", []],
  [' " , ', []],
  ['"  " "()"', []],
])("textTerms(%p): words and quoted phrases", (input, expected) => {
  expect(textTerms(input)).toEqual(expected);
});

describe("textFilter", () => {
  test.each(["molen", "korenmolen", "art nouveau"])("5 letters and more match anywhere: %s", (term) => {
    expect(textFilter("?t", term)).toBe(`CONTAINS(LCASE(STR(?t)), "${term}")`);
  });

  /** The pattern as the endpoint reads it: out of the string literal, run as a regex. */
  function pattern(term: string): RegExp {
    const m = /^REGEX\(LCASE\(STR\(\?t\)\), ("(?:[^"\\]|\\.)*")\)$/.exec(textFilter("?t", term));
    if (!m) throw new Error(textFilter("?t", term));
    return new RegExp(readLiteral(m[1] as string), "u");
  }

  test("shorter words only at the start of a word", () => {
    const art = pattern("art");
    for (const hit of ["art nouveau", "de art-deco", "(artistiek)", "één art"]) expect(art.test(hit)).toBe(true);
    for (const miss of ["kwart", "partij", "éart"]) expect(art.test(miss)).toBe(false);
  });

  test.each([".*", "a|b", "(x", "x)+", "[a]", "a{2}", "^$", "x\\", 'a"b', "?", "\\u00"])("regex syntax is plain text: %p", (term) => {
    const re = pattern(term);
    expect(re.test(`zie ${term} hier`)).toBe(true);
    expect(re.test("zie abba aaxx hier")).toBe(false);
  });
});
