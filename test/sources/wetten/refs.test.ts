import { expect, test } from "bun:test";
import { aliasFor } from "../../../src/sources/wetten/aliases.ts";
import { jciUrl, parseArtikelRef, parseJci, parseWetInput } from "../../../src/sources/wetten/refs.ts";

test.each([
  ["3:4", { ref: { artikel: "3:4" } }],
  ["artikel 3:4", { ref: { artikel: "3:4" } }],
  ["Art. 6:162 lid 2", { ref: { artikel: "6:162", lid: "2" } }],
  ["6:162 lid 2 sub b", { ref: { artikel: "6:162", lid: "2", onderdeel: "b" } }],
  ["1a", { ref: { artikel: "1a" } }],
  ["3.4", { suggestion: "3:4" }],
  ["", { error: expect.any(String) }],
  ["foo bar", { error: expect.any(String) }],
])("parseArtikelRef(%p)", (s, want) => expect(parseArtikelRef(s)).toEqual(want));

test("parseJci", () => {
  expect(parseJci("jci1.31:c:BWBR0005537&artikel=3:4&lid=2")).toEqual({
    bwbId: "BWBR0005537",
    ref: { artikel: "3:4", lid: "2" },
  });
  expect(parseJci("https://wetten.overheid.nl/jci1.3:c:BWBR0005289&artikel=6:162")).toEqual({
    bwbId: "BWBR0005289",
    ref: { artikel: "6:162" },
  });
  expect(parseJci("jci1.3:c:BWBR0005289")).toEqual({ bwbId: "BWBR0005289" });
  expect(parseJci("Awb")).toBeUndefined();
});

test("parseWetInput", () => {
  expect(parseWetInput("BWBR0005537")).toEqual({ bwbId: "BWBR0005537" });
  expect(parseWetInput("jci1.31:c:BWBR0005537&artikel=3:4")).toEqual({
    jci: { bwbId: "BWBR0005537", ref: { artikel: "3:4" } },
  });
  expect(parseWetInput("BW boek 6")).toEqual({ name: "bw", boek: "6" });
  expect(parseWetInput("Gemeentewet")).toEqual({ name: "Gemeentewet" });
});

test("aliases", () => {
  expect(aliasFor("Awb")).toBe("BWBR0005537");
  expect(aliasFor("bw boek 6")).toBe("BWBR0005289");
  expect(aliasFor("bw8")).toBe("BWBR0005034");
  expect(aliasFor("Ow")).toBeUndefined();
});

test.each(["Lijst I", "Bijlage 2", "bijlage", "Tabel A"])("a bijlage label is a reference: %s", (s) => {
  expect(parseArtikelRef(s)).toEqual({ ref: { artikel: s } });
});

test("a Juriconnect id can name a bijlage", () => {
  expect(parseJci("jci1.3:c:BWBR0001941&bijlage=I")?.ref).toEqual({ artikel: "bijlage I" });
});

test("jciUrl links a bijlage unit by its number", () => {
  expect(jciUrl("BWBR0001941", "Lijst Ia", "2026-12-22", "2026-12-22")).toBe("https://wetten.overheid.nl/jci1.3:c:BWBR0001941&bijlage=Ia");
  expect(jciUrl("BWBR0001941", "Bijlage", "2026-12-22", "2026-12-22")).toBe("https://wetten.overheid.nl/jci1.3:c:BWBR0001941");
});

test.each([
  ["2.3.5", { artikel: "2.3.5" }],
  ["artikel 3.1.1 lid 2", { artikel: "3.1.1", lid: "2" }],
  ["1.2.3a", { artikel: "1.2.3a" }],
  ["II", { artikel: "II" }],
  ["artikel XLIV onderdeel b", { artikel: "XLIV", onderdeel: "b" }],
])("a literal artikel number: %s", (s, ref) => {
  expect(parseArtikelRef(s)).toEqual({ ref });
});

test("an artikel of a bijlage: asked, read from a Juriconnect id and linked with its bijlage", () => {
  expect(parseArtikelRef("Bijlage 2 artikel 5 lid 2")).toEqual({ ref: { artikel: "5", bijlage: "Bijlage 2", lid: "2" } });
  expect(parseJci("jci1.3:c:BWBR0005537&bijlage=2&artikel=5")?.ref).toEqual({ artikel: "5", bijlage: "Bijlage 2" });
  expect(jciUrl("BWBR0005537", "Bijlage 2 artikel 5", "2026-12-22", "2026-12-22")).toBe("https://wetten.overheid.nl/jci1.3:c:BWBR0005537&bijlage=2&artikel=5");
});
