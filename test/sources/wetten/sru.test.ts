import { expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { cqlEscape, liveSearch, liveVersion, parseRecords, sruUrl, uniqueRegelingen, VERSION_TTL_S } from "../../../src/sources/wetten/sru.ts";
import { drive, runTest, runTestExit, text, world } from "../../support/effect.ts";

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

function sruQueries(): string[] {
  return world().calls.map((c) => new URL(c.url).searchParams.get("query") ?? "");
}

test("liveVersion: the version with the moment the SRU answered, kept as long as it is cached", async () => {
  const out = await runTest(
    Effect.gen(function* () {
      const read = () => drive(liveVersion("BWBR0005537", "2026-12-18"));
      const start = yield* Clock.currentTimeMillis;
      const first = yield* read();
      const answered = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust((VERSION_TTL_S - 60) * 1000);
      const cached = yield* read();
      yield* TestClock.adjust(120_000);
      const beforeRefresh = yield* Clock.currentTimeMillis;
      const refreshed = yield* read();
      return { start, first, answered, cached, beforeRefresh, refreshed };
    }),
    { route: () => text(xml), clock: "test" },
  );
  expect(out.first.version?.bwbId).toBe("BWBR0005537");
  expect(out.first.checkedAt).toBeGreaterThanOrEqual(out.start);
  expect(out.first.checkedAt).toBeLessThanOrEqual(out.answered);
  expect(out.cached).toEqual(out.first);
  expect(out.refreshed.checkedAt).toBeGreaterThanOrEqual(out.beforeRefresh);
  expect(sruQueries()).toHaveLength(2);
});

test("liveVersion: a zichtdatum is asked and cached apart; no version is an answer with its moment too", async () => {
  const empty = `<searchRetrieveResponse><numberOfRecords>0</numberOfRecords><records></records></searchRetrieveResponse>`;
  const out = await runTest(
    Effect.gen(function* () {
      const seen = yield* liveVersion("BWBR0005537", "2026-08-20", "2026-08-20");
      const newest = yield* liveVersion("BWBR0005537", "2026-08-20");
      return { seen, newest };
    }),
    { route: () => text(empty) },
  );
  expect(out.seen.version).toBeUndefined();
  expect(out.seen.checkedAt).toBeGreaterThan(0);
  expect(sruQueries()).toEqual([
    'dcterms.identifier="BWBR0005537" and overheidbwb.geldigheidsdatum=2026-08-20 and overheidbwb.zichtdatum=2026-08-20',
    'dcterms.identifier="BWBR0005537" and overheidbwb.geldigheidsdatum=2026-08-20',
  ]);
});

test("liveVersion: a zichtdatum that is no day is refused; a refusal or an HTML page is an UpstreamError", async () => {
  const bad = await runTest(Effect.flip(liveVersion("BWBR0005537", "2026-08-20", "2026-08-20 or x")), { route: () => text(xml) });
  expect(bad).toBeInstanceOf(ToolInputError);
  expect(world().calls).toHaveLength(0);
  const diag = `<searchRetrieveResponse><diagnostics><diagnostic><message>Unsupported index</message></diagnostic></diagnostics></searchRetrieveResponse>`;
  for (const body of [diag, "<html>oops</html>"]) {
    const err = await runTest(Effect.flip(liveVersion("BWBR0005537", "2026-08-20")), { route: () => text(body) });
    expect(err).toBeInstanceOf(UpstreamError);
  }
});

test("uniqueRegelingen: the version that started last, in the place of the first", () => {
  const base = parseRecords(xml).versions[0];
  if (!base) throw new Error("fixture without records");
  const v = (bwbId: string, geldigVanaf: string) => ({ ...base, bwbId, geldigVanaf });
  const rows = uniqueRegelingen([v("BWBR0000001", "2020-01-01"), v("BWBR0000002", "2021-01-01"), v("BWBR0000001", "2026-12-17"), v("BWBR0000001", "2024-01-01")]);
  expect(rows.map((r) => `${r.bwbId} ${r.geldigVanaf}`)).toEqual(["BWBR0000001 2026-12-17", "BWBR0000002 2021-01-01"]);
});
