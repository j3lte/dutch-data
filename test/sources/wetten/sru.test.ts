import { expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { cqlEscape, liveSearch, parseRecords, sruUrl } from "../../../src/sources/wetten/sru.ts";
import { runTest, runTestExit, text, world } from "../../support/effect.ts";

const xml = await Bun.file(new URL("../../fixtures/wetten/sru-awb.xml", import.meta.url)).text();

test("parseRecords reads the fixture", () => {
  const r = parseRecords(xml);
  expect(r.total).toBe(4529);
  expect(r.next).toBe(3);
  expect(r.versions).toHaveLength(2);
  expect(r.versions[0]).toMatchObject({
    bwbId: "BWBR0005537",
    titel: "Algemene wet bestuursrecht",
    type: "wet",
    geldigVanaf: "2026-12-11",
    geldigTot: null,
    rechtsgebied: ["Staats- en bestuursrecht", "Bestuursrecht"],
    xmlUrl: "https://repository.officiele-overheidspublicaties.nl/bwb/BWBR0005537/2026-12-11_0/xml/BWBR0005537_2026-12-11_0.xml",
  });
  expect(r.versions[1]?.bwbId).toBe("BWBR0008120");
});

test("sruUrl encodes the query", () => {
  const u = sruUrl('overheidbwb.titel any "a b"', 1, 10);
  expect(u).toContain("x-connection=BWB");
  expect(u).toContain("maximumRecords=10");
  expect(new URL(u).searchParams.get("query")).toBe('overheidbwb.titel any "a b"');
});

test("cqlEscape", () => {
  expect(cqlEscape('zorg"plicht')).toBe('"zorg\\"plicht"');
  expect(cqlEscape("a\\b")).toBe('"a\\\\b"');
});

const search = { query: "algemene wet bestuursrecht", peildatum: "2026-12-18", max: 10 };

test("liveSearch: peildatum in URL, one row per id, exact title first", async () => {
  const two = xml.replace("BWBR0008120", "BWBR0005537"); // second record = another version of the same id
  const rows = await runTest(liveSearch(search), { route: () => text(two) });
  expect(world().calls[0]?.url).toContain("geldigheidsdatum%3D2026-12-18");
  expect(rows).toHaveLength(1);
  expect(rows[0]?.zichtVanaf).toBe("2026-12-11");

  // the later zichtVanaf comes SECOND in the input and must still win
  const later = two.replace("<overheidbwb:zichtperiode_startdatum>2001-01-01", "<overheidbwb:zichtperiode_startdatum>2027-01-01").replace("<overheidbwb:geldigheidsperiode_startdatum>2001-01-01", "<overheidbwb:geldigheidsperiode_startdatum>2027-01-01");
  const pickedLater = await runTest(liveSearch(search), { route: () => text(later) });
  expect(pickedLater[0]).toMatchObject({ zichtVanaf: "2027-01-01", geldigVanaf: "2027-01-01" });

  const rows2 = await runTest(liveSearch(search), { route: () => text(xml) });
  expect(rows2.map((v) => v.bwbId)).toEqual(["BWBR0005537", "BWBR0008120"]);
  const rev = xml.replace("Algemene wet bestuursrecht</dcterms:title>", "Algemene wet bestuursrecht (oud)</dcterms:title>").replace("Derde tranche Algemene wet bestuursrecht", "Algemene Wét Bestuursrecht");
  const rows3 = await runTest(liveSearch(search), { route: () => text(rev) });
  expect(rows3[0]?.bwbId).toBe("BWBR0008120");
});

test("liveSearch: SRU diagnostic is an UpstreamError", async () => {
  const body = '<?xml version="1.0"?><diagnostics><diagnostic><uri>x</uri><details>cql.serverChoice</details><message>Unsupported index</message></diagnostic></diagnostics>';
  const exit = await runTestExit(liveSearch(search), { route: () => text(body) });
  expect(exit._tag).toBe("Failure");
  const err = await runTest(Effect.flip(liveSearch(search)), { route: () => text(body) });
  expect(err).toBeInstanceOf(UpstreamError);
  expect((err as UpstreamError).message).toContain("Unsupported index");
});

test("liveSearch: uses `all`, rejects a non-SRU body and a bad peildatum", async () => {
  await runTest(liveSearch(search), { route: () => text(xml) });
  expect(new URL(world().calls[0]?.url ?? "").searchParams.get("query")).toContain('overheidbwb.titel all "algemene wet bestuursrecht"');
  const err = await runTest(Effect.flip(liveSearch(search)), { route: () => text("<html>oops</html>") });
  expect(err).toBeInstanceOf(UpstreamError);
  for (const peildatum of ["2026-02-30", "2026-13-45", "2026-00-10", "18-12-2026", '2026-12-18" or x']) {
    const e = await runTest(Effect.flip(liveSearch({ ...search, peildatum })), { route: () => text(xml) });
    expect(e).toBeInstanceOf(ToolInputError);
  }
});
