import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { buildCql } from "../../../src/sources/bekendmakingen/cql.ts";
import { source } from "../../../src/sources/bekendmakingen/index.ts";
import { searchTool, textTool } from "../../../src/sources/bekendmakingen/tools.ts";
import { drive, json, runDriven, runTest, text, type Route } from "../../support/effect.ts";
import { either, facetXml, fixture, OUDEGRACHT, pdokRoute, sruRoute, viaRunner, xml, type Obj, type SruRequest } from "./support.ts";

const ALL_INDEX = buildCql({}, { privacy: false, sort: "none" });
const XML_URL = "https://repository.overheid.nl/frbr/officielepublicaties/gmb/2026/gmb-2026-594713/1/xml/gmb-2026-594713.xml";

function decodes(tool: typeof searchTool | typeof textTool, input: Record<string, unknown>): boolean {
  return Schema.decodeUnknownExit(tool.parameters as unknown as Schema.Codec<unknown, unknown>)(input)._tag === "Success";
}

/** The SRU answers of a small, consistent index: creators, terms, search pages, counts, one lookup and its XML. */
function sru(over: (r: SruRequest) => string | undefined = () => undefined, seen: SruRequest[] = []): Route {
  return either(
    sruRoute((r) => {
      seen.push(r);
      const special = over(r);
      if (special) return special;
      if (r.query.includes("dt.creator all")) return facetXml("dt.creator", [["Utrecht", 900]]);
      if (r.query === ALL_INDEX) return facetXml(r.facet?.includes("w.activiteit") ? "w.activiteit" : "dt.type", [["omgevingsvergunning", 900], ["evenementenvergunning", 100]]);
      if (r.facet) return fixture("facets.xml");
      if (r.query.startsWith("dt.identifier==")) return fixture("lookup.xml");
      return fixture("search.xml");
    }),
    (u) => (u.href === XML_URL ? text(fixture("text.xml"), 200, "application/xml") : undefined),
  );
}

describe("bekendmakingen source", () => {
  test("metadata: two read-only tools, no raw tool, the default deadline", () => {
    expect(source.id).toBe("bekendmakingen");
    expect(source.licence).toBe("CC0 1.0");
    expect(source.defaultTtlSeconds).toBe(900);
    expect(source.tools.map((t) => t.name)).toEqual(["bekendmakingen_search", "bekendmakingen_text"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.raw).toBeUndefined();
      expect(t.deadlineSeconds).toBeUndefined();
    }
  });

  test("every parameter is described; descriptions stay short", () => {
    for (const t of source.tools) {
      const props = (inputJsonSchema(t.parameters) as { properties: Record<string, { description?: string }> }).properties;
      for (const [k, p] of Object.entries(props)) expect([`${t.name}.${k}`, Boolean(p.description)]).toEqual([`${t.name}.${k}`, true]);
      expect(t.description.length).toBeLessThan(460);
    }
  });

  test("the search description points to tk for Kamerstukken, the text description to tk_text", () => {
    expect(searchTool.description).toContain("tk_fulltext_search");
    expect(textTool.description).toContain("tk_text");
  });

  test("schemas accept the documented examples and refuse what they should", () => {
    expect(decodes(searchTool, {})).toBe(true);
    expect(decodes(searchTool, { zoek: "parkeren", organisatie: "Den Haag", soort: "verkeersbesluit", blad: "gemeenteblad", van: "2026-01-01", tot: "2026-12-31", limit: 50, start: 21 })).toBe(true);
    expect(decodes(searchTool, { bij: "Oudegracht 119, Utrecht", straalM: 250, soort: "omgevingsvergunning" })).toBe(true);
    expect(decodes(searchTool, { groepeerOp: "soort", organisatie: "Utrecht", top: 5 })).toBe(true);
    expect(decodes(searchTool, { blad: "kamerstuk" })).toBe(false);
    expect(decodes(searchTool, { van: "2026-13-01" })).toBe(false);
    expect(decodes(searchTool, { van: "1-1-2026" })).toBe(false);
    expect(decodes(searchTool, { start: 10_000 })).toBe(false);
    expect(decodes(searchTool, { limit: 101 })).toBe(false);
    expect(decodes(searchTool, { straalM: 10 })).toBe(false);
    expect(decodes(searchTool, { groepeerOp: "titel" })).toBe(false);
    expect(decodes(textTool, { id: "gmb-2026-594713" })).toBe(true);
    expect(decodes(textTool, { id: "stcrt-2021-48246-n1", max: 500, offset: 100 })).toBe(true);
    expect(decodes(textTool, { id: "kst-36713-9" })).toBe(false);
    expect(decodes(textTool, { id: "gmb-2026-594713", max: 100 })).toBe(false);
  });
});

describe("bekendmakingen_search", () => {
  test("gemeente + soort: items newest first, paging, the 10 000 hit note, one request per step", async () => {
    const seen: SruRequest[] = [];
    const out = await runDriven(viaRunner(searchTool, { organisatie: "Utrecht", soort: "omgevingsvergunning", blad: "gemeenteblad", limit: 4 }), { route: sru(() => undefined, seen), clock: "test" });
    expect(out.isError).toBe(false);
    const r = JSON.parse(out.text) as Obj;
    expect(r.totaal).toBe(12345);
    expect(r.getoond).toBe(4);
    expect(r.volgende).toBe(5);
    expect((r.items as Obj[]).map((i) => i.id)).toContain("gmb-2026-591710");
    expect(r.notities).toEqual(["totaal is the server's estimate.", "Only the first 10 000 hits can be paged; narrow with van/tot."]);
    expect(r.bron).toContain("officielebekendmakingen.nl");
    const search = seen.at(-1);
    expect(search?.query).toContain('dt.creator=="Utrecht"');
    expect(search?.query).toContain('dt.type=="omgevingsvergunning"');
    expect(search?.query).toContain("NOT dt.type==");
    expect(search?.query).toContain('NOT dt.type adj "Gerechtelijke aankondigingen"');
  });

  test("a short page is the end: no volgende, though totaal (an estimate) says more", async () => {
    const out = await runDriven(viaRunner(searchTool, { zoek: "x", limit: 20 }), { route: sru(), clock: "test" });
    const r = JSON.parse(out.text) as Obj;
    expect(r.getoond).toBe(4);
    expect(r.volgende).toBeUndefined();
  });

  test("a person record that slips through the server filter is not shown", async () => {
    const route = sru((r) => (r.facet || r.query.startsWith("dt.") ? undefined : fixture("old-person.xml")));
    const out = await runDriven(viaRunner(searchTool, { zoek: "faillissement" }), { route, clock: "test" });
    const r = JSON.parse(out.text) as Obj;
    expect(r.items).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("stcrt-2022-1643");
  });

  test("alleenTitel without zoek is an input error without a request", async () => {
    const seen: SruRequest[] = [];
    const out = await runDriven(viaRunner(searchTool, { alleenTitel: true }), { route: sru(() => undefined, seen), clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("alleenTitel needs zoek");
    expect(seen).toHaveLength(0);
  });

  test("bij 'lat,lon': the point only, no street clause from the reverse-geocoded address", async () => {
    const seen: SruRequest[] = [];
    const route = either(pdokRoute(OUDEGRACHT), sru(() => undefined, seen));
    const out = await runDriven(viaRunner(searchTool, { bij: "52.0907,5.1214" }), { route, clock: "test" });
    expect(out.isError).toBe(false);
    const q = seen.at(-1)?.query ?? "";
    expect(q).toContain('w.locatiepunt within/etrs89 "52.0907 5.1214 0.5"');
    expect(q).not.toContain("geometrielabel");
  });

  test("bij a wijk is an input error like a gemeente", async () => {
    const route = either(pdokRoute({ type: "wijk", weergavenaam: "Wijk 00 Binnenstad", at: "5.1 52.09" }), sru());
    const out = await runDriven(viaRunner(searchTool, { bij: "WK034400" }), { route, clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("not a location");
  });

  test("a later page says where it starts", async () => {
    const out = await runDriven(viaRunner(searchTool, { zoek: "parkeren", start: 21, limit: 4 }), { route: sru(), clock: "test" });
    const r = JSON.parse(out.text) as Obj;
    expect(r.vanaf).toBe(21);
    expect(r.volgende).toBe(25);
  });

  test("bij: PDOK point and street in the CQL, afstandM per item, the coverage note", async () => {
    const seen: SruRequest[] = [];
    const route = either(pdokRoute(OUDEGRACHT), sru(() => undefined, seen));
    const out = await runDriven(viaRunner(searchTool, { bij: "Oudegracht 119, Utrecht", soort: "omgevingsvergunning", straalM: 500 }), { route, clock: "test" });
    expect(out.isError).toBe(false);
    const r = JSON.parse(out.text) as Obj;
    const items = r.items as Obj[];
    expect(items.every((i) => "afstandM" in i)).toBe(true);
    expect((r.notities as string[])[1]).toContain("Matched by point and by street name");
    const q = seen.at(-1)?.query ?? "";
    expect(q).toContain('w.locatiepunt within/etrs89 "52.0905 5.1205 0.5"');
    expect(q).toContain('w.geometrielabel="Oudegracht" AND w.geometrielabel="Utrecht"');
  });

  test.each([
    ["Oudegracht, Utrecht", {}, undefined],
    ["Oudegragt, Utrecht", {}, true],
    ["Oudegragt, Utrecht", { groepeerOp: "soort" }, true],
  ])("bij %s %j: the answer names the place used, benadering when its name differs", async (bij, more, benadering) => {
    const route = either(pdokRoute({ type: "weg", weergavenaam: "Oudegracht, Utrecht", at: "5.1205 52.0905" }), sru());
    const out = await runDriven(viaRunner(searchTool, { bij, ...more }), { route, clock: "test" });
    expect(out.isError).toBe(false);
    expect((JSON.parse(out.text) as Obj).bij).toEqual({ naam: "Oudegracht, Utrecht", ...(benadering ? { benadering } : {}) });
  });

  test("bij a whole woonplaats is an input error without any SRU request", async () => {
    const seen: SruRequest[] = [];
    const route = either(pdokRoute({ type: "woonplaats", weergavenaam: "Utrecht", at: "5.1 52.09" }), sru(() => undefined, seen));
    const out = await runDriven(viaRunner(searchTool, { bij: "Utrecht" }), { route, clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("not a location");
    expect(seen).toHaveLength(0);
  });

  test("bij that PDOK does not find is an error", async () => {
    const out = await runDriven(viaRunner(searchTool, { bij: "Nergensstraat 1" }), { route: either(pdokRoute(undefined), sru()), clock: "test" });
    expect(out.isError).toBe(true);
  });

  test("groepeerOp counts instead of items, from one request without records", async () => {
    const seen: SruRequest[] = [];
    const out = await runDriven(viaRunner(searchTool, { groepeerOp: "soort", organisatie: "Utrecht", blad: "gemeenteblad", top: 3 }), { route: sru(() => undefined, seen), clock: "test" });
    const r = JSON.parse(out.text) as Obj;
    expect(r.items).toBeUndefined();
    expect(r.totaal).toBe(6854);
    expect((r.groepen as Obj[])[0]).toEqual({ waarde: "overige overheidsinformatie", aantal: 2919 });
    expect(r.notities).toEqual([
      "totaal is the server's estimate.",
      "These are the first 3 groups and there may be more: raise top (max 100).",
      "soort: an older publication counts under its old label and its rubriek, so groups can overlap.",
    ]);
    const last = seen.at(-1);
    expect(last?.query).toContain('NOT dt.type adj "Gerechtelijke aankondigingen"');
    expect(last?.params.get("maximumRecords")).toBe("0");
    expect(last?.facet).toBe("3:dt.type");
  });

  test("groepeerOp organisatie without blad warns that courts and agencies are in it", async () => {
    const out = await runDriven(viaRunner(searchTool, { groepeerOp: "organisatie" }), { route: sru(), clock: "test" });
    expect((JSON.parse(out.text) as Obj).notities).toContain("organisatie counts include courts, agencies and other bodies; add blad or organisatietype to limit them.");
  });

  test.each([
    [20, undefined],
    [2, "These are the first 2 groups and there may be more: raise top (max 100)."],
  ])("groepeerOp with top %d over 2 groups", async (top, note) => {
    const route = sru(() => facetXml("dt.creator", [["Utrecht", 9], ["Ede", 1]]));
    const out = await runDriven(viaRunner(searchTool, { groepeerOp: "organisatie", blad: "gemeenteblad", top }), { route, clock: "test" });
    expect((JSON.parse(out.text) as Obj).notities).toEqual(["totaal is the server's estimate.", ...(note ? [note] : [])]);
  });

  test("100 groups is the most: no advice to raise top", async () => {
    const many = Array.from({ length: 100 }, (_, i): [string, number] => [`Orgaan ${i}`, 1]);
    const out = await runDriven(viaRunner(searchTool, { groepeerOp: "organisatie", blad: "gemeenteblad", top: 100 }), { route: sru(() => facetXml("dt.creator", many)), clock: "test" });
    expect((JSON.parse(out.text) as Obj).notities).toContain("These are the first 100 groups and there may be more: narrow with blad, organisatietype, soort or van/tot.");
  });

  test.each([
    [{ organisatie: "utrecht" }, true],
    [{ organisatie: "Utrecht", groepeerOp: "soort" }, true],
    [{ organisatie: "Utrecht", organisatietype: "gemeente" }, false],
    [{ organisatie: "Utrecht", blad: "provinciaalblad" }, false],
    [{ organisatie: "Utrecht", blad: "staatscourant" }, true],
  ])("a name of a gemeente and a provincie: %o", async (input, warned) => {
    const route = sru((r) => (r.query.includes("dt.creator all") ? facetXml("dt.creator", [["Utrecht", 900]]) : undefined));
    const out = await runDriven(viaRunner(searchTool, input), { route, clock: "test" });
    const r = JSON.parse(out.text) as Obj;
    const note = "Utrecht is a gemeente and a provincie: both are counted. Set organisatietype to gemeente or provincie for one.";
    expect((r.notities as string[]).includes(note)).toBe(warned);
  });

  test.each([
    ["gemeente Utrecht", "gemeente"],
    ["Provincie Utrecht", "provincie"],
  ])("%s: the prefix names the body", async (organisatie, type) => {
    const seen: SruRequest[] = [];
    const route = sru((r) => (r.query.includes("dt.creator all") ? facetXml("dt.creator", [["Utrecht", 900]]) : undefined), seen);
    const out = await runDriven(viaRunner(searchTool, { organisatie }), { route, clock: "test" });
    expect(seen.at(-1)?.query).toContain(`w.organisatietype=="${type}"`);
    expect(seen.at(-1)?.query).toContain('dt.creator=="Utrecht"');
    expect(((JSON.parse(out.text) as Obj).notities as string[]).join(" ")).not.toContain("both are counted");
  });

  test.each([
    ["no hits for a typed prefix", { organisatie: "gemeente Utrecht" }, 0, true],
    ["no hits in groups", { organisatie: "gemeente Utrecht", groepeerOp: "soort" }, 0, true],
    ["hits", { organisatie: "gemeente Utrecht" }, 3, false],
    ["no prefix", { organisatie: "Utrecht", organisatietype: "gemeente" }, 0, false],
    ["a given organisatietype", { organisatie: "gemeente Utrecht", organisatietype: "gemeente" }, 0, false],
  ])("an empty answer says when the organisatietype came from the prefix: %s", async (_, input, hits, said) => {
    const route = sru((r) => {
      if (r.query.includes("dt.creator all")) return facetXml("dt.creator", [["Utrecht", 900]]);
      return hits === 0 ? facetXml("dt.type", [], 0) : undefined;
    });
    const out = await runDriven(viaRunner(searchTool, input), { route, clock: "test" });
    const body = JSON.parse(out.text) as Obj;
    const notes = ((body.notities ?? []) as string[]).join(" ");
    expect(body.totaal === 0).toBe(hits === 0);
    expect(notes.includes('organisatietype gemeente was read from the prefix in "gemeente Utrecht"')).toBe(said);
  });

  test("a given organisatietype wins over the prefix", async () => {
    const seen: SruRequest[] = [];
    const route = sru((r) => (r.query.includes("dt.creator all") ? facetXml("dt.creator", [["Utrecht", 900]]) : undefined), seen);
    await runDriven(viaRunner(searchTool, { organisatie: "gemeente Utrecht", organisatietype: "provincie" }), { route, clock: "test" });
    expect(seen.at(-1)?.query).toContain('w.organisatietype=="provincie"');
    expect(seen.at(-1)?.query).not.toContain('w.organisatietype=="gemeente"');
  });

  test("a resolved organisatie name that differs from the input is returned", async () => {
    const route = sru((r) => (r.query.includes("dt.creator all") ? facetXml("dt.creator", [["'s-Gravenhage", 9]]) : undefined));
    const out = await runDriven(viaRunner(searchTool, { organisatie: "Den Haag" }), { route, clock: "test" });
    expect((JSON.parse(out.text) as Obj).organisatie).toBe("'s-Gravenhage");
    const grouped = await runDriven(viaRunner(searchTool, { organisatie: "Den Haag", groepeerOp: "soort" }), { route, clock: "test" });
    expect((JSON.parse(grouped.text) as Obj).organisatie).toBe("'s-Gravenhage");
  });

  test("an unknown organisatie is an input error naming the nearest", async () => {
    const route = sru((r) => (r.query.includes("dt.creator all") ? facetXml("dt.creator", []) : r.query === ALL_INDEX ? facetXml("dt.creator", [["Utrecht", 900], ["Rotterdam", 400]]) : undefined));
    const out = await runDriven(viaRunner(searchTool, { organisatie: "Utrech" }), { route, clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Did you mean Utrecht");
  });

  test("0 hits on an unknown soort: input error with candidates", async () => {
    const route = sru((r) => (r.query.includes('dt.type=="omgevingsvergunningg"') ? fixture("empty.xml") : undefined));
    const out = await runDriven(viaRunner(searchTool, { soort: "omgevingsvergunningg" }), { route, clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Did you mean omgevingsvergunning");
  });

  test("0 hits on a known soort is a real, empty answer", async () => {
    const route = sru((r) => (r.query.includes('dt.type=="evenementenvergunning"') ? fixture("empty.xml") : undefined));
    const out = await runDriven(viaRunner(searchTool, { soort: "evenementenvergunning", van: "2026-12-01" }), { route, clock: "test" });
    expect(out.isError).toBe(false);
    const r = JSON.parse(out.text) as Obj;
    expect(r.totaal).toBe(0);
    expect(r.items).toEqual([]);
    expect(r.volgende).toBeUndefined();
  });

  test("0 hits on a soort the index spells with a capital: retried once in the published spelling", async () => {
    const seen: SruRequest[] = [];
    const route = sru((r) => {
      if (r.query.includes('dt.type=="verdrag"')) return fixture("empty.xml");
      if (r.query === ALL_INDEX) return facetXml("dt.type", [["Verdrag", 50]]);
      return undefined;
    }, seen);
    const out = await runDriven(viaRunner(searchTool, { soort: "verdrag", blad: "tractatenblad" }), { route, clock: "test" });
    expect(out.isError).toBe(false);
    expect((JSON.parse(out.text) as Obj).totaal).toBe(12345);
    expect(seen.filter((s) => s.query.includes("dt.type==")).map((s) => /dt\.type=="(\w+)"/.exec(s.query)?.[1])).toEqual(["verdrag", "Verdrag"]);
  });

  test("a soort about private persons is refused without a request", async () => {
    const seen: SruRequest[] = [];
    const out = await runDriven(viaRunner(searchTool, { soort: "echtscheiding of ontbinding" }), { route: sru(() => undefined, seen), clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("publications about private persons");
    expect(seen).toHaveLength(0);
  });

  test("van after tot is refused", async () => {
    const out = await runDriven(viaRunner(searchTool, { van: "2026-12-31", tot: "2026-01-01" }), { route: sru(), clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("is after tot");
  });

  test("an SRU diagnostic is an error with the hint", async () => {
    const out = await runDriven(viaRunner(searchTool, { zoek: "x" }), { route: sruRoute(() => fixture("diagnostic.xml")), clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("rejected the query");
    expect(out.text).toContain("quoted phrases");
  });

  test("an upstream 500 is an error naming the source", async () => {
    const out = await runDriven(
      viaRunner(searchTool, { zoek: "x" }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 })),
      { route: sruRoute(() => xml("down", 500)), clock: "test" },
    );
    expect(out.isError).toBe(true);
    expect(out.text).toContain("bekendmakingen");
  });
});

describe("bekendmakingen_text", () => {
  test("metadata and the text of the XML manifestation", async () => {
    const out = await runDriven(viaRunner(textTool, { id: "GMB-2026-594713", max: 500 }), { route: sru(), clock: "test" });
    expect(out.isError).toBe(false);
    const r = JSON.parse(out.text) as Obj;
    expect(r).toMatchObject({ id: "gmb-2026-594713", blad: "Gemeenteblad", soort: "omgevingsvergunning", reactieTot: "2027-01-28" });
    expect(String(r.terInzage)).toStartWith("https://");
    expect(String(r.tekst).length).toBeLessThanOrEqual(500);
    expect(String(r.tekst)).toContain("Omgevingsvergunning");
    expect(r.volgende).toBeGreaterThan(0);
  });

  test("continuing at offset = volgende gives the next part", async () => {
    const route = sru();
    const first = JSON.parse((await runDriven(viaRunner(textTool, { id: "gmb-2026-594713", max: 500 }), { route, clock: "test" })).text) as Obj;
    const second = JSON.parse((await runDriven(viaRunner(textTool, { id: "gmb-2026-594713", max: 500, offset: first.volgende as number }), { route, clock: "test" })).text) as Obj;
    expect(second.tekst).not.toBe(first.tekst);
  });

  test("an id the index does not know is an input error", async () => {
    const route = sru((r) => (r.query.startsWith("dt.identifier==") ? fixture("empty.xml") : undefined));
    const out = await runDriven(viaRunner(textTool, { id: "gmb-2020-1" }), { route, clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("not found");
  });

  test("a kst- id is refused by the schema with a pointer to tk_text", async () => {
    const out = await runDriven(viaRunner(textTool, { id: "kst-36713-9" }), { route: sru(), clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("tk_text");
  });

  test("a rubriek about private persons is not served: the error carries the link", async () => {
    const person = fixture("lookup.xml").replace(/(<dcterms:type scheme="OVERHEIDop.Rubriek">)omgevingsvergunning/, "$1echtscheiding of ontbinding");
    const seen: SruRequest[] = [];
    const out = await runDriven(viaRunner(textTool, { id: "gmb-2026-594713" }), { route: sru((r) => (r.query.startsWith("dt.identifier==") ? person : undefined), seen), clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("private persons");
    expect(out.text).toContain("https://zoek.officielebekendmakingen.nl/gmb-2026-594713.html");
  });

  test("an older Staatscourant record with an old person label next to the generic rubriek is refused (stcrt-2022-1643)", async () => {
    const route = sru((r) => (r.query.startsWith("dt.identifier==") ? fixture("old-person.xml") : undefined));
    const out = await runDriven(viaRunner(textTool, { id: "stcrt-2022-1643" }), { route, clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("private persons");
    expect(out.text).toContain("https://zoek.officielebekendmakingen.nl/stcrt-2022-1643.html");
  });

  test("an old label with only a generic rubriek is refused too", async () => {
    const generic = fixture("old-person.xml").replace(/(<dcterms:type scheme="OVERHEIDop.Rubriek">)[^<]*/, "$1overige overheidsinformatie").replace(/(Staatscourant">)[^<]*/, "$1Gerechtelijke aankondigingen | Ontkenning vaderschap");
    const out = await runDriven(viaRunner(textTool, { id: "stcrt-2022-1643" }), { route: sru((r) => (r.query.startsWith("dt.identifier==") ? generic : undefined)), clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("private persons");
  });

  test("a PDF gzd:url is no text: the link and a message", async () => {
    const pdf = fixture("old-person.xml").replace(/(<dcterms:type[^>]*>)[^<]*/g, "$1Vergunningen");
    const out = await runDriven(viaRunner(textTool, { id: "stcrt-2022-1643" }), { route: sru((r) => (r.query.startsWith("dt.identifier==") ? pdf : undefined)), clock: "test" });
    expect(out.isError).toBe(false);
    const r = JSON.parse(out.text) as Obj;
    expect(r.tekst).toBeNull();
    expect(String(r.itemUrl)).toEndWith(".pdf");
  });

  test("without an XML manifestation: the PDF link and a message, no text", async () => {
    const noXml = fixture("lookup.xml").replace(/<gzd:url>[^<]*<\/gzd:url>/, "").replace(/<gzd:itemUrl manifestation="xml">[^<]*<\/gzd:itemUrl>/, "");
    const out = await runDriven(viaRunner(textTool, { id: "gmb-2026-594713" }), { route: sru((r) => (r.query.startsWith("dt.identifier==") ? noXml : undefined)), clock: "test" });
    expect(out.isError).toBe(false);
    const r = JSON.parse(out.text) as Obj;
    expect(r.tekst).toBeNull();
    expect(r.melding).toContain("No XML text");
    expect(String(r.itemUrl)).toContain("gmb-2026-594713");
  });

  test("an XML URL on another host is never fetched", async () => {
    const evil = fixture("lookup.xml")
      .replace(/<gzd:url>[^<]*<\/gzd:url>/, "<gzd:url>http://169.254.169.254/latest/meta-data/xml/x</gzd:url>")
      .replace(/<gzd:itemUrl manifestation="xml">[^<]*/, '<gzd:itemUrl manifestation="xml">http://169.254.169.254/latest/meta-data/xml/y');
    const seen: SruRequest[] = [];
    const route = either(sru((r) => (r.query.startsWith("dt.identifier==") ? evil : undefined), seen), (u) => (u.hostname === "169.254.169.254" ? text("secret") : undefined));
    const out = await runDriven(viaRunner(textTool, { id: "gmb-2026-594713" }), { route, clock: "test" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("unexpected location");
  });
});

describe("MCP round trip", () => {
  function viaMcp(route: Route, name: string, input: Record<string, unknown>) {
    return runTest(
      drive(
        Effect.gen(function* () {
          const config = yield* AppConfig;
          const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
          const listed = yield* client.listTools({});
          const result = yield* client.callTool({ name, arguments: input });
          return { names: listed.tools.map((t) => t.name), result };
        }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 })),
      ),
      { route, clock: "test" },
    );
  }
  const textOf = (r: { content: readonly { type: string; text?: string }[] }): string => r.content.map((c) => c.text ?? "").join("\n");

  test("search answers as TOON rows with the attribution", async () => {
    const { names, result } = await viaMcp(sru(), "bekendmakingen_search", { blad: "gemeenteblad", limit: 4 });
    expect(names).toEqual(["bekendmakingen_search", "bekendmakingen_text"]);
    expect(result.isError).toBeFalsy();
    const out = textOf(result as never);
    expect(out).toContain("gmb-2026-587395");
    expect(out).toContain("officielebekendmakingen.nl");
  });

  test("text answers", async () => {
    const { result } = await viaMcp(sru(), "bekendmakingen_text", { id: "gmb-2026-594713" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result as never)).toContain("Omgevingsvergunning");
  });

  test("an upstream error is an isError result", async () => {
    const { result } = await viaMcp(() => json({}, 500), "bekendmakingen_search", { zoek: "x" });
    expect(result.isError).toBe(true);
    expect(textOf(result as never)).toContain("bekendmakingen");
  });
});
