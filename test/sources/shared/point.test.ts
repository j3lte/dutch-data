/** One place from text (src/sources/shared/point.ts): coordinates as typed, or a geocoded address. Offline. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { isPostcodeOnly, placeOf, puntFromRd, puntFromWgs84 } from "../../../src/sources/shared/point.ts";
import { json, runTest, world } from "../../support/effect.ts";

const C = { source: "overheid", breakerKey: "overheid-pdok" };

function doc(type: string, weergavenaam: string): () => Response {
  return () => json({ response: { numFound: 1, docs: [{ type, weergavenaam, centroide_ll: "POINT(4.8926 52.3731)" }] } });
}

describe("punt", () => {
  test("degrees to 6 decimals, RD metres to 1", () => {
    expect(puntFromRd(140000.25, 455000.25)).toMatchObject({ x: 140000.3, y: 455000.3 });
    expect(puntFromWgs84(52.37312345, 4.8926)).toMatchObject({ lat: 52.373123, lon: 4.8926 });
  });
});

describe("placeOf", () => {
  test("RD coordinates: no request, exact, and `precise` keeps them as typed", async () => {
    const p = await runTest(placeOf(C, " 140000.25,455000.49 ", "point"));
    expect(p).toMatchObject({ naam: "140000.25,455000.49", exact: true, given: "rd", notes: [], punt: { x: 140000.3, y: 455000.5 }, precise: { x: 140000.25, y: 455000.49 } });
    expect(world().calls).toHaveLength(0);
  });
  test("lon,lat is swapped and said so", async () => {
    const p = await runTest(placeOf(C, "4.8926,52.3731", "point"));
    expect(p.punt).toMatchObject({ lat: 52.3731, lon: 4.8926 });
    expect(p.precise).toMatchObject({ lat: 52.3731, lon: 4.8926 });
    expect(p.notes).toEqual(["read as lon,lat and swapped to lat,lon"]);
    expect(p.given).toBe("wgs84");
  });
  test("an address is geocoded: not exact", async () => {
    const p = await runTest(placeOf(C, "Dam 1, Amsterdam", "point"), { route: doc("adres", "Dam 1, 1012JS Amsterdam") });
    expect(p).toMatchObject({ naam: "Dam 1, 1012JS Amsterdam", exact: false, given: "wgs84", notes: [], punt: { lat: 52.3731, lon: 4.8926 } });
  });
  test("a caller can give its own hint for what is not an address", async () => {
    const e = await runTest(Effect.flip(placeOf(C, "Amsterdam", "point", "Give coordinates.")), { route: doc("woonplaats", "Woonplaats Amsterdam") });
    expect(e).toMatchObject({ hint: "Give coordinates." });
  });
  test("a place is no point; the message names the parameter", async () => {
    const e = await runTest(Effect.flip(placeOf(C, "Amsterdam", "point")), { route: doc("woonplaats", "Woonplaats Amsterdam") });
    expect(e.message).toStartWith('point "Amsterdam" is not an address the Locatieserver knows');
    expect(JSON.stringify(e)).toContain("landmarks");
  });
});

describe("isPostcodeOnly", () => {
  test.each([["3511 CE", true], [" 3511ce ", true], ["3511 CE 12", false], ["Dam 1, 1012 JS", false], ["3511", false]])("%j: %p", (text, only) => {
    expect(isPostcodeOnly(text)).toBe(only);
  });
});
