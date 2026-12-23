import { expect, test } from "bun:test";
import { aliasFor } from "../../../src/sources/wetten/aliases.ts";
import { jciUrl, type LinkVersion, parseArtikelRef, parseJci, parseWetInput, versionId } from "../../../src/sources/wetten/refs.ts";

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

/** A version seen from the day it took effect. */
function since(bwbId: string): LinkVersion {
  return { bwbId, geldigVanaf: "2026-01-01", zichtVanaf: "2026-01-01" };
}
const DATED = "&z=2026-01-01&g=2026-01-01";

test("jciUrl links a bijlage unit by its number", () => {
  expect(jciUrl(since("BWBR0001941"), "Lijst Ia")).toBe(`https://wetten.overheid.nl/jci1.3:c:BWBR0001941&bijlage=Ia${DATED}`);
  expect(jciUrl(since("BWBR0001941"), "Bijlage")).toBe(`https://wetten.overheid.nl/jci1.3:c:BWBR0001941${DATED}`);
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
  expect(jciUrl(since("BWBR0005537"), "Bijlage 2 artikel 5")).toBe(`https://wetten.overheid.nl/jci1.3:c:BWBR0005537&bijlage=2&artikel=5${DATED}`);
});

// z = the day the version is seen from: later than g for a retroactive correction, never before g (HTTP 400)
test.each([
  ["seen from its start", "2026-08-15", "2026-08-15", "&z=2026-08-15&g=2026-08-15"],
  ["a later correction", "2026-08-15", "2026-11-10", "&z=2026-11-10&g=2026-08-15"],
  ["published before it took effect", "2026-08-15", "2026-06-01", "&z=2026-08-15&g=2026-08-15"],
  ["no zicht known", "2026-08-15", undefined, "&g=2026-08-15"],
  ["an empty zicht", "2026-08-15", "", "&g=2026-08-15"],
  ["no start known", "", "2026-11-10", ""],
])("jciUrl of a version %s", (_name, geldigVanaf, zichtVanaf, dates) => {
  const v: LinkVersion = { bwbId: "BWBR0005537", geldigVanaf, ...(zichtVanaf === undefined ? {} : { zichtVanaf }) };
  expect(jciUrl(v)).toBe(`https://wetten.overheid.nl/jci1.3:c:BWBR0005537${dates}`);
});

test("jciUrl puts the dates after bijlage and artikel, and parseJci reads them back", () => {
  const v = { bwbId: "BWBR0005537", geldigVanaf: "2026-08-15", zichtVanaf: "2026-11-10" };
  expect(jciUrl(v, { bijlage: "Bijlage 2", artikel: "5" })).toBe("https://wetten.overheid.nl/jci1.3:c:BWBR0005537&bijlage=2&artikel=5&z=2026-11-10&g=2026-08-15");
  expect(parseJci(jciUrl(v, "3:4"))).toEqual({ bwbId: "BWBR0005537", ref: { artikel: "3:4" }, peildatum: "2026-08-15", zichtdatum: "2026-11-10" });
});

test.each([
  ["z before g in the id", "&z=2026-11-10&g=2026-08-15", { peildatum: "2026-08-15", zichtdatum: "2026-11-10" }],
  ["g before z in the id", "&g=2026-08-15&z=2026-11-10", { peildatum: "2026-08-15", zichtdatum: "2026-11-10" }],
  ["g alone", "&g=2026-08-15", { peildatum: "2026-08-15" }],
  ["z alone: the site opens the version in force on z", "&z=2026-08-20", { peildatum: "2026-08-20", zichtdatum: "2026-08-20" }],
  ["a z earlier than g: the first day of the version", "&z=2026-08-01&g=2026-08-15", { peildatum: "2026-08-15", zichtdatum: "2026-08-15" }],
  ["a z that is no day", "&z=2026-02-30&g=2026-01-01", { peildatum: "2026-01-01", ongeldig: ["z=2026-02-30"] }],
  ["a g that is no day: z has nothing to go with", "&z=2026-01-01&g=2026", { ongeldig: ["g=2026"] }],
  ["empty dates", "&z=&g=", {}],
])("parseJci, dates: %s", (_name, dates, want) => {
  expect(parseJci(`jci1.3:c:BWBR0005537${dates}`)).toEqual({ bwbId: "BWBR0005537", ...want });
});

test.each([
  ["https://x/bwb/BWBR0005537/2026-12-17_0/xml/BWBR0005537_2026-12-17_0.xml", "2026-12-17_0"],
  ["https://x/bwb/BWBR0005537/2026-08-15_12/xml/BWBR0005537_2026-08-15_12.xml", "2026-08-15_12"],
  ["https://x/bwb/BWBR0005537/xml/BWBR0005537.xml", undefined],
])("versionId(%p)", (url, want) => expect(versionId(url)).toBe(want));
