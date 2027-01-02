import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { accidentFeatures, accidentHits, cqlFor, gemeenteOf, officialGemeente, typeNameFor } from "../../../src/sources/rws/bron.ts";
import { json, runDriven, text, world } from "../../support/effect.ts";

function thrown(f: () => unknown): ToolInputError {
  try {
    f();
  } catch (e) {
    if (e instanceof ToolInputError) return e;
    throw e;
  }
  throw new Error("expected a ToolInputError");
}

const HITS = '<?xml version="1.0"?><wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs/2.0" numberMatched="5093" numberReturned="0" timeStamp="2026-12-18T14:00:00Z"/>';
const EXCEPTION = '<?xml version="1.0"?><ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1"><ows:Exception><ows:ExceptionText>Illegal property name: foo</ows:ExceptionText></ows:Exception></ows:ExceptionReport>';

describe("cqlFor", () => {
  test("whitelisted fields, AND-ed; afloop and bebouwdeKom mapped to BRON's values", () => {
    expect(cqlFor({ gemeente: "'s-Gravenhage", afloop: "dodelijk" })).toBe("gemeente = '''s-Gravenhage' AND verkeersongeval_afloop = 'Dodelijk'");
    expect(cqlFor({ afloop: "ums" })).toBe("verkeersongeval_afloop = 'Uitsluitend materiele schade'");
    expect(cqlFor({ bebouwdeKom: true, wegbeheerder: "Rijk" })).toBe("wegbeheerder = 'Rijk' AND bebouwde_kom = 'Binnen'");
    expect(cqlFor({ bebouwdeKom: false })).toBe("bebouwde_kom = 'Buiten'");
  });
  test("straatnaam is a contains match; % and _ are refused", () => {
    expect(cqlFor({ straatnaam: "Rijksweg" })).toBe("straatnaam ILIKE '%Rijksweg%'");
    expect(thrown(() => cqlFor({ straatnaam: "A_2" })).message).toContain("straatnaam");
    expect(() => cqlFor({ straatnaam: "100%" })).toThrow(ToolInputError);
    // a backslash escapes the closing % of the pattern
    expect(() => cqlFor({ straatnaam: "Dam\\" })).toThrow(ToolInputError);
  });
  test("a year range filters jaar_ongeval; no filter at all is undefined", () => {
    expect(cqlFor({ jaar: 2022, jaarTot: 2024, provincie: "Utrecht" })).toBe("provincie = 'Utrecht' AND jaar_ongeval BETWEEN 2022 AND 2024");
    expect(cqlFor({ jaar: 2024 })).toBeUndefined();
    expect(cqlFor({})).toBeUndefined();
  });
});

describe("typeNameFor", () => {
  test("one year, the range, the default", () => {
    expect(typeNameFor({ jaar: 2023 })).toBe("ongevallen_2023");
    expect(typeNameFor({ jaar: 2022, jaarTot: 2024 })).toBe("ongevallen_2022_2024");
    expect(typeNameFor({ jaar: 2023, jaarTot: 2023 })).toBe("ongevallen_2023");
    expect(typeNameFor({})).toBe("ongevallen_2024");
  });
  test("outside 2022-2024: the hint points at the rws skill's older years", () => {
    expect(thrown(() => typeNameFor({ jaar: 2021 })).hint).toContain("rws skill");
    expect(() => typeNameFor({ jaar: 2023, jaarTot: 2022 })).toThrow(ToolInputError);
  });
});

describe("WFS calls", () => {
  test("accidentHits: resultType=hits with the CQL filter, numberMatched parsed", async () => {
    const n = await runDriven(accidentHits("ongevallen_2024", "gemeente = '''s-Gravenhage'"), { route: () => text(HITS, 200, "application/xml") });
    expect(n).toBe(5093);
    const u = new URL(world().calls[0]?.url ?? "");
    expect(u.searchParams.get("resultType")).toBe("hits");
    expect(u.searchParams.get("typeNames")).toBe("ongevallen_2024");
    expect(u.searchParams.get("cql_filter")).toBe("gemeente = '''s-Gravenhage'");
  });
  test("no filter: no cql_filter parameter", async () => {
    await runDriven(accidentHits("ongevallen_2024", undefined), { route: () => text(HITS, 200, "application/xml") });
    expect(new URL(world().calls[0]?.url ?? "").searchParams.has("cql_filter")).toBe(false);
  });
  test("an ExceptionReport is an UpstreamError with its text", async () => {
    const e = await runDriven(Effect.flip(accidentHits("ongevallen_2024", "x = 1")), { route: () => text(EXCEPTION, 400, "application/xml") });
    expect(e).toBeInstanceOf(UpstreamError);
    const e2 = await runDriven(Effect.flip(accidentHits("ongevallen_2024", "x = 1")), { route: () => text(EXCEPTION, 200, "application/xml") });
    expect((e2 as UpstreamError).message).toContain("Illegal property name");
  });
  test("an ExceptionReport with another error status shows its text too", async () => {
    const e = await runDriven(Effect.flip(accidentHits("ongevallen_2024", "x = 1")), { route: () => new Response(EXCEPTION, { status: 403, statusText: "Forbidden" }) });
    expect(e).toMatchObject({ status: 403, reason: "status" });
    expect((e as UpstreamError).message).toStartWith("403 Forbidden: Illegal property name");
  });
  test("accidentFeatures: GeoJSON in EPSG:4326, count", async () => {
    const fc = { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Point", coordinates: [5.1, 52.1] }, properties: { jaar_ongeval: 2024 } }] };
    const f = await runDriven(accidentFeatures("ongevallen_2024", "gemeente = 'Utrecht'", 5), { route: () => json(fc) });
    expect(f).toHaveLength(1);
    const u = new URL(world().calls[0]?.url ?? "");
    expect(u.searchParams.get("count")).toBe("5");
    expect(u.searchParams.get("srsName")).toBe("EPSG:4326");
    expect(u.searchParams.get("outputFormat")).toBe("application/json");
  });
  test("officialGemeente: PDOK's gemeentenaam for a common name", async () => {
    const name = await runDriven(officialGemeente("Den Haag"), { route: (u) => (u.hostname === "api.pdok.nl" ? json({ response: { numFound: 1, docs: [{ gemeentenaam: "'s-Gravenhage" }, { gemeentenaam: "De Bilt" }] } }) : undefined) });
    expect(name).toBe("'s-Gravenhage");
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("fq")).toBe("type:gemeente");
  });
  test("officialGemeente: exact, unique suffix, alias; ambiguous and non-matching hits refused", async () => {
    const pdok = (names: string[]) => (u: URL) => (u.hostname === "api.pdok.nl" ? json({ response: { docs: names.map((gemeentenaam) => ({ gemeentenaam })) } }) : undefined);
    expect(await runDriven(officialGemeente("sudwest fryslan"), { route: pdok(["Súdwest-Fryslân"]) })).toBe("Súdwest-Fryslân");
    expect(await runDriven(officialGemeente("Hengelo"), { route: pdok(["Hengelo (O)"]) })).toBe("Hengelo (O)");
    expect(await runDriven(officialGemeente("Den Bosch"), { route: pdok(["'s-Hertogenbosch", "De Bilt"]) })).toBe("'s-Hertogenbosch");
    const bergens = ["Bergen (NH)", "Bergen (L)", "Bergen op Zoom"];
    for (const [asked, name] of [["Bergen (NH.)", "Bergen (NH)"], ["Bergen (LI)", "Bergen (L)"], ["Bergen (L.)", "Bergen (L)"]] as const)
      expect(await runDriven(officialGemeente(asked), { route: pdok(bergens) })).toBe(name);
    const bergen = await runDriven(Effect.flip(officialGemeente("Bergen")), { route: pdok(["Bergen (L)", "Bergen (NH)", "Bergen op Zoom"]) });
    expect(bergen).toBeInstanceOf(ToolInputError);
    expect(bergen.message).toContain("Bergen (L)");
    expect(bergen.message).toContain("Bergen (NH)");
    const haag = await runDriven(Effect.flip(officialGemeente("Haag")), { route: pdok(["'s-Gravenhage", "De Bilt"]) });
    expect(haag).toBeInstanceOf(ToolInputError);
    expect(haag.message).toContain("'s-Gravenhage");
  });
  test("gemeenteOf: the name with its CBS code (GM + PDOK's gemeentecode); no match: the name, code null", async () => {
    const pdok = (docs: object[]) => (u: URL) => (u.hostname === "api.pdok.nl" ? json({ response: { docs } }) : undefined);
    expect(await runDriven(gemeenteOf("Den Haag"), { route: pdok([{ gemeentenaam: "'s-Gravenhage", gemeentecode: "0518" }]) })).toEqual({ naam: "'s-Gravenhage", code: "GM0518" });
    expect(await runDriven(gemeenteOf("Den Bosch"), { route: pdok([{ gemeentenaam: "De Bilt", gemeentecode: "0310" }]) })).toEqual({ naam: "'s-Hertogenbosch", code: null });
    expect(await runDriven(gemeenteOf("Atlantis"), { route: pdok([]) })).toEqual({ naam: "Atlantis", code: null });
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("fl")).toBe("gemeentenaam,gemeentecode");
  });
  test("officialGemeente: no PDOK match keeps the name as given", async () => {
    expect(await runDriven(officialGemeente("Atlantis"), { route: () => json({ response: { docs: [] } }) })).toBe("Atlantis");
  });
});
