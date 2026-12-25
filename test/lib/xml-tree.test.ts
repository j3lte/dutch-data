import { describe, expect, test } from "bun:test";
import { attributes, parseXml } from "../../src/lib/xml-tree.ts";

describe("parseXml", () => {
  test("nesting, text with entities, CDATA kept raw, comments and declarations skipped", () => {
    const root = parseXml(`<?xml version="1.0"?><!DOCTYPE a SYSTEM "x.dtd" [ <!ELEMENT v (#PCDATA)> ]>
<!-- <no/> --><a x="1 > 0" y='two &amp; three'><b>A &amp; <![CDATA[<b> &amp;]]></b><c/></a><d/>`);
    expect(root?.name).toBe("a");
    expect(root?.children.map((c) => c.name)).toEqual(["b", "c"]);
    expect(root?.children[0]?.text).toBe("A & <b> &amp;");
    expect(attributes(root?.open ?? "")).toEqual(new Map([["x", "1 > 0"], ["y", "two & three"]]));
  });
  for (const [name, xml] of [
    ["nothing", ""],
    ["plain text", "Not Found"],
    ["a truncated document", "<a><b>x</b>"],
    ["a mismatched end tag", "<a><b></a></b>"],
    ["an unterminated comment", "<a><!-- </a>"],
    ["an unterminated tag", "<a x='1></a>"],
    ["absurd depth", `${"<a>".repeat(500)}${"</a>".repeat(500)}`],
  ] as const) {
    test(`${name} gives undefined`, () => expect(parseXml(xml)).toBeUndefined());
  }
});

describe("hostile and odd input", () => {
  test("a 2 MB open tag without '=' is refused quickly", () => {
    const started = performance.now();
    expect(parseXml(`<a><Layer ${"a".repeat(2_000_000)}></Layer></a>`)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(2000);
  });
  test("attributes are read in one pass: 60 000 characters without '=' take no time", () => {
    const started = performance.now();
    const root = parseXml(`<a ${"a".repeat(60_000)} b="1"></a>`);
    expect(attributes(root?.open ?? "").get("b")).toBe("1");
    expect(performance.now() - started).toBeLessThan(2000);
  });
  test("a tag of up to 64 KB is read, a longer one is not", () => {
    expect(parseXml(`<a x="${"y".repeat(60_000)}"/>`)?.name).toBe("a");
    expect(parseXml(`<a x="${"y".repeat(66_000)}"/>`)).toBeUndefined();
  });
  test("an apostrophe in a comment inside a DOCTYPE", () => {
    expect(parseXml(`<!DOCTYPE a [ <!-- the server's own --> <?pi it's ?> <!ELEMENT a EMPTY> ]><a/>`)?.name).toBe("a");
  });
});
