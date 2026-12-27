/** Cursor-based XML helpers (src/lib/xml-scan.ts). */
import { describe, expect, test } from "bun:test";
import { attr, elements, firstText, plainText, rootElement, text } from "../../src/lib/xml-scan.ts";

describe("xml-scan", () => {
  test("plainText paragraphs, tables, numbered titles", () => {
    expect(plainText("<para>a</para><para/><para>b</para>")).toBe("a\n\nb");
    expect(plainText("<title><nr>4</nr>Beslissing</title><informaltable><row><entry>x</entry><entry>y</entry></row></informaltable>")).toBe("4 Beslissing\nx | y |");
  });
  test("plainText: block tags with attributes, closed and not", () => {
    expect(plainText('a<para id="1"/>b<title x="y">c</title><listitem n="2">d')).toBe("a\nbc\n\n- d");
    expect(plainText("<title <para/>a")).toBe("a");
    expect(plainText("a <title b")).toBe("a <title b");
    for (const open of ["<title ", "<listitem ", "<b "]) expect(plainText(`x${open.repeat(200_000)}`)).toStartWith("x");
    expect(plainText(`x${"<title ".repeat(200_000)}>y`)).toBe("xy");
  });
  test("text: a tag that is never closed stays", () => {
    expect(text("a <b>c</b> <d")).toBe("a c <d");
    expect(text(`x${"<b ".repeat(200_000)}`)).toStartWith("x");
  });
  test("attr: single quotes, no value and a long name are no match", () => {
    expect(attr(` a='1' b c="2"`, "a")).toBeUndefined();
    expect(attr(` a='1' b c="2"`, "b")).toBeUndefined();
    expect(attr(` a='1' b c = "2"`, "c")).toBe("2");
    expect(attr(` ${"a".repeat(300_000)} id="1"`, "id")).toBe("1");
  });
  test("elements: name boundary, self-closing, attributes", () => {
    const xml = `<id>A</id><identifier>B</identifier><id x="1"/><id>C</id>`;
    expect(elements(xml, "id").map((e) => e.inner)).toEqual(["A", "", "C"]);
    expect(attr(elements(xml, "id")[1]?.open ?? "", "x")).toBe("1");
    expect(attr(` psi:type="http://x/hogerBeroep" type="t"`, "type")).toBe("t");
    expect(attr(` psi:type="http://x/hogerBeroep" type="t"`, "psi:type")).toBe("http://x/hogerBeroep");
    expect(firstText("<a><b> x  <i>y</i> </b></a>", "b")).toBe("x y");
  });
  test("elements: an unclosed element stops the scan", () => {
    expect(elements("<p>a</p><p>b<p>c</p>", "p").map((e) => e.inner)).toEqual(["a", "b<p>c"]);
    expect(elements("<p>a</p><p>never closed", "p").map((e) => e.inner)).toEqual(["a"]);
  });
  test("rootElement: last closing tag, not <uitspraak.info>", () => {
    const r = rootElement(`<x/><uitspraak id="1"><uitspraak.info>i</uitspraak.info><p/></uitspraak>`, ["uitspraak", "conclusie"]);
    expect(r).toEqual({ name: "uitspraak", inner: "<uitspraak.info>i</uitspraak.info><p/>" });
    expect(rootElement("<conclusie>c</conclusie>", ["uitspraak", "conclusie"])?.inner).toBe("c");
    expect(rootElement("<uitspraak>unclosed", ["uitspraak"])).toBeUndefined();
  });
});
