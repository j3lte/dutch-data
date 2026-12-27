/** XML text helpers (src/lib/xml.ts): a fixed entity table, no expansion. */
import { describe, expect, test } from "bun:test";
import { decode, escapeXml, replaceClosed } from "../../src/lib/xml.ts";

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
