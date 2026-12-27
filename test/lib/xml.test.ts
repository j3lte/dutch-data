/** XML text helpers (src/lib/xml.ts): a fixed entity table, no expansion. */
import { describe, expect, test } from "bun:test";
import { closedElements, closedPart, decode, type ElementPattern, escapeXml, replaceClosed, replaceElements } from "../../src/lib/xml.ts";

describe("decode", () => {
  test.each([
    ["a &amp; b", "a & b"],
    ["&lt;p&gt; &quot;x&quot; &apos;y&apos;", "<p> \"x\" 'y'"],
    ["&nbsp;", "\u00a0"],
    ["&#233;&#x20AC;&#X20ac;", "é€€"],
    ["&#99999999;", "&#99999999;"], // out of range stays
    ["&unknown; &foo1; &amp_x;", "&unknown; &foo1; &amp_x;"],
    ["&toString; &constructor; &__proto__;", "&toString; &constructor; &__proto__;"], // no prototype lookups
    ["&AMP; &Nbsp;", "&AMP; &Nbsp;"], // names are case-sensitive by default
    ["&amp;amp;", "&amp;"], // one pass: no double decoding
    ["no entities", "no entities"],
  ])("%j → %j", (s, want) => {
    expect(decode(s)).toBe(want);
  });
  test.each([
    ["&AMP; &Nbsp; &LT;", "& \u00a0 <"],
    ["&Constructor;", "&Constructor;"],
    ["&#233;", "é"],
  ])("ignoreCase: %j → %j", (s, want) => {
    expect(decode(s, { ignoreCase: true })).toBe(want);
  });
});

describe("replaceClosed", () => {
  test.each<[string, string, string]>([
    ["no end: nothing changes", "a <b", "a <b"],
    ["the text after the last end stays", "a <b>c</b> <d", "a c <d"],
    ["the end alone", ">", ">"],
  ])("%s", (_name, xml, want) => {
    expect(replaceClosed(xml, ">", /<[^>]+>/g, "")).toBe(want);
  });
  test("a function gives the text for each match", () => {
    expect(replaceClosed("<a><b/> <c", ">", /<[^>]+>/g, (tag) => (tag.endsWith("/>") ? "-" : tag))).toBe("<a>- <c");
  });
});

describe("escapeXml", () => {
  test.each([
    ["a & b < c > d", "a &amp; b &lt; c &gt; d"],
    ["&amp;", "&amp;amp;"],
    ['"quotes" stay', '"quotes" stay'],
    ["", ""],
  ])("%j → %j", (s, want) => {
    expect(escapeXml(s)).toBe(want);
  });
  test("decode undoes escapeXml", () => {
    const s = "<fes:Literal>R&D 'x'</fes:Literal>";
    expect(decode(escapeXml(s))).toBe(s);
  });
});

describe("closedPart", () => {
  test.each([
    ["a>b>c", "a>b>"],
    ["abc", ""],
    ["", ""],
  ])("%j → %j", (xml, want) => {
    expect(closedPart(xml, ">")).toBe(want);
  });
});

describe("closedElements", () => {
  const ROW: ElementPattern = { start: /<row(?=[\s>])/g, close: /<\/row>/g };
  const ENTRY: ElementPattern = { start: /<entry(?=[\s>/])/g, close: /<\/entry>/g, selfClosing: true };
  /** The same as one expression. */
  const ROW_RE = /<row(?=[\s>])([^>]*)>([\s\S]*?)<\/row>/g;
  const ENTRY_RE = /<entry(?=[\s>/])([^>]*?)(?:\/>|>([\s\S]*?)<\/entry>)/g;
  function matches(xml: string, re: RegExp): unknown[] {
    return Array.from(xml.matchAll(re), (m) => ({ at: m.index, outer: m[0], attrs: m[1], inner: m[2] ?? "" }));
  }

  test("place, attributes and content", () => {
    expect([...closedElements('a<row x="1">b</row><rows>c</rows><row>d</row>', ROW)]).toEqual([
      { at: 1, outer: '<row x="1">b</row>', attrs: ' x="1"', inner: "b" },
      { at: 33, outer: "<row>d</row>", attrs: "", inner: "d" },
    ]);
  });

  test.each([
    "<row>a<row>b</row>c</row>",
    "<row />a<row>b</row>",
    "<row>a</row><row>b",
    "<row <row>a</row>",
    "<row>a</row><row ",
    "<entry/><entry a='1'/><entry />",
    "<entry>a<entry/>b</entry><entry>c",
    "<entry>a</entry><entry>b<entry/><entry c/>",
    "<entry <entry <entry/>",
    "<!-- <row> --><row><![CDATA[</row>]]></row>",
    "",
  ])("finds what the expression finds: %j", (xml) => {
    expect([...closedElements(xml, ROW)]).toEqual(matches(xml, ROW_RE) as never);
    expect([...closedElements(xml, ENTRY)]).toEqual(matches(xml, ENTRY_RE) as never);
  });

  test("two scans of one pattern do not disturb each other", () => {
    const xml = "<row>a</row><row>b</row>";
    const pairs = [...closedElements(xml, ROW)].map((e) => [e.inner, ...Array.from(closedElements(xml, ROW), (x) => x.inner)]);
    expect(pairs).toEqual([["a", "a", "b"], ["b", "a", "b"]]);
    const inner: string[] = [];
    for (const e of closedElements(xml, ROW)) for (const x of closedElements(e.outer, ROW)) inner.push(x.inner);
    expect(inner).toEqual(["a", "b"]);
  });

  test("a missing closing tag is looked for once", () => {
    let searches = 0;
    class Counted extends RegExp {
      override exec(s: string): RegExpExecArray | null {
        searches++;
        return super.exec(s);
      }
    }
    const close = new Counted("</entry>", "g");
    const open = "<entry>".repeat(500);
    expect([...closedElements(open, { ...ENTRY, close })]).toEqual([]);
    expect(searches).toBe(1);
    expect([...closedElements(`${open}<entry/>`, { ...ENTRY, close })]).toHaveLength(1);
    expect(searches).toBe(2);
  });

  test("a large document", () => {
    expect([...closedElements("<row>a</row>".repeat(50_000), ROW)]).toHaveLength(50_000);
    for (const open of ["<row>", "<row ", "<entry>", "<entry "]) {
      expect([...closedElements(open.repeat(200_000), open.startsWith("<row") ? ROW : ENTRY)]).toEqual([]);
      expect([...closedElements(`${open.repeat(200_000)}>`, open.startsWith("<row") ? ROW : ENTRY)]).toEqual([]);
    }
  });

  test("replaceElements keeps what is around them", () => {
    expect(replaceElements('a<row x="1">b</row>c<row>d</row>e<row>', ROW, (e) => `[${e.inner}$&]`)).toBe("a[b$&]c[d$&]e<row>");
    expect(replaceElements("no rows", ROW, () => "x")).toBe("no rows");
  });
});

test("replaceClosed gives the pattern nothing after the last end", () => {
  const seen: string[] = [];
  class Seen extends RegExp {
    override [Symbol.replace](s: string, to: never): string {
      seen.push(s);
      return super[Symbol.replace](s, to);
    }
  }
  expect(replaceClosed(`a<b>c${"<".repeat(1_000)}`, ">", new Seen("<[^>]+>", "g"), "")).toBe(`ac${"<".repeat(1_000)}`);
  expect(replaceClosed("<".repeat(1_000), ">", new Seen("<[^>]+>", "g"), "")).toBe("<".repeat(1_000));
  expect(seen).toEqual(["a<b>"]);
});
