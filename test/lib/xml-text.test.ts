/** Generic XML → text (src/lib/xml-text.ts). */
import { describe, expect, test } from "bun:test";
import { xmlToText } from "../../src/lib/xml-text.ts";

describe("xmlToText", () => {
  test.each([
    { name: "block elements become lines", xml: "<a><al>een</al><al>twee</al></a>", want: "een\ntwee" },
    { name: "metadata and the XML declaration are dropped", xml: '<?xml version="1.0"?><metadata><x>m</x></metadata><al>tekst</al>', want: "tekst" },
    { name: "table cells are joined with a bar", xml: "<row><entry>a</entry><entry>b</entry></row>", want: "a | b |" },
    { name: "entities are decoded, whitespace collapsed", xml: "<al>a &amp;   b\n\n c</al>", want: "a & b c" },
    { name: "br and tab", xml: "<al>x<br/>y<w:tab/>z</al>", want: "x\ny z" },
    { name: "blank lines collapse", xml: "<al>a</al><al></al><al></al><al>b</al>", want: "a\n\nb" },
  ])("$name", ({ xml, want }) => {
    expect(xmlToText(xml)).toBe(want);
  });

  test("what is never closed stays as text", () => {
    expect(xmlToText("<al>a</al><metadata>b <x")).toBe("a\nb <x");
    expect(xmlToText("<al>a</al><?xml b")).toBe("a\n<?xml b");
    for (const open of ["<metadata>", "<?xml ", "<a "]) expect(xmlToText(`<al>x</al>${open.repeat(200_000)}`)).toStartWith("x");
  });
});
