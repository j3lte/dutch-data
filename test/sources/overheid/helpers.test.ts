// Pure helpers split out of the protocol clients and the catalog: filter placement, paging, resource and format picks.
import { describe, expect, test } from "bun:test";
import { pagingNote, take, type Taken } from "../../../src/sources/overheid/arcgis.ts";
import { closedReason, formatCode } from "../../../src/sources/overheid/catalog.ts";
import { serverSide, type Caps } from "../../../src/sources/overheid/ogc.ts";
import { pickResource } from "../../../src/sources/overheid/query.ts";
import { parseCond, type Row } from "../../../src/sources/overheid/spec.ts";

describe("OGC API: which filters run on the server", () => {
  const part3: Caps = { filter: true, casei: true, queryables: ["naam", "code"] };
  const part3NoCasei: Caps = { ...part3, casei: false };
  const plain: Caps = { filter: false, casei: false, queryables: ["naam", "limit", "BBOX"] };
  test.each([
    ["Part 3: = on a queryable", part3, "naam=Utrecht", true],
    ["Part 3: >= on a queryable", part3, "code>=10", true],
    ["Part 3: not a queryable", part3, "inwoners=5", false],
    ["Part 3: ~ with CASEI", part3, "naam~berg", true],
    ["Part 3: ~ without CASEI stays local", part3NoCasei, "naam~berg", false],
    ["Part 3: ~ with a % wildcard stays local", part3, "naam~50%", false],
    ["Part 3: ~ with a _ wildcard stays local", part3, "naam~a_b", false],
    ["Part 3: ~ with a backslash stays local", part3, "naam~a\\b", false],
    ["no Part 3: = on a declared name as a query parameter", plain, "naam=Utrecht", true],
    ["no Part 3: an undeclared name stays local", plain, "code=1", false],
    ["no Part 3: other operators stay local", plain, "naam!=Utrecht", false],
    ["no Part 3: ~ stays local", plain, "naam~berg", false],
    ["no Part 3: a reserved parameter name stays local", plain, "limit=5", false],
    ["no Part 3: reserved names are case-insensitive", plain, "BBOX=1", false],
  ] as const)("%s", (_, caps, cond, want) => {
    expect(serverSide(parseCond(cond), caps, new Set(caps.queryables))).toBe(want);
  });
});

describe("ArcGIS paging", () => {
  function byId(r: Row): unknown {
    return r.id;
  }
  test.each([
    ["fresh rows", [], [{ id: 1 }, { id: 2 }], 10, { fresh: 2, dupes: 0 }, [1, 2]],
    ["duplicates (an unstable sort over two pages) are dropped", [1, 2], [{ id: 1 }, { id: 3 }, { id: 3 }], 10, { fresh: 1, dupes: 2 }, [1, 2, 3]],
    ["stops at the limit (servers that ignore resultRecordCount)", [1, 2], [{ id: 3 }, { id: 4 }], 3, { fresh: 1, dupes: 0 }, [1, 2, 3]],
    ["rows without an id are always kept", [1], [{ id: null }, { id: null }], 10, { fresh: 2, dupes: 0 }, [1, null, null]],
  ] as [string, unknown[], Row[], number, Taken, unknown[]][])("take: %s", (_, before, got, limit, want, ids) => {
    const rows: Row[] = before.map((id) => ({ id }));
    const seen = new Set<unknown>(before);
    expect(take(rows, seen, got, byId, limit)).toEqual(want);
    expect(rows.map(byId)).toEqual(ids);
  });
  test("take: a page seen before counts only duplicates", () => {
    const rows: Row[] = [];
    const seen = new Set<unknown>();
    const page = [{ id: "a" }, { id: "b" }];
    take(rows, seen, page, byId, 10);
    expect(take(rows, seen, page, byId, 10)).toEqual({ fresh: 0, dupes: 2 });
    expect(rows).toHaveLength(2);
  });
  const IGNORED = "server negeert resultOffset (paging): alleen de eerste 7 rijen; verfijn met filter, where of bbox";
  const NO_PAGING = "laag ondersteunt geen paging: alleen de eerste 7 rijen (maxRecordCount); verfijn met filter, where of bbox";
  test.each([
    ["a repeated page: offset ignored", { fresh: 0, dupes: 3 }, true, true, IGNORED],
    ["a repeated page wins over no paging", { fresh: 0, dupes: 3 }, true, false, IGNORED],
    ["more rows but no paging", { fresh: 3, dupes: 0 }, true, false, NO_PAGING],
    ["some duplicates, more pages", { fresh: 2, dupes: 1 }, true, true, undefined],
    ["last page without paging", { fresh: 3, dupes: 0 }, false, false, undefined],
    ["an empty page", { fresh: 0, dupes: 0 }, false, true, undefined],
  ] as [string, Taken, boolean, boolean, string | undefined][])("pagingNote: %s", (_, t, more, pages, want) => {
    expect(pagingNote(t, more, pages, 7)).toBe(want);
  });
});

describe("overheid_query resource pick", () => {
  const rs = [{ name: "Instroom 2023" }, { name: "Instroom 2024" }, {}];
  test.each([
    ["1", "Instroom 2023"],
    ["2", "Instroom 2024"],
    // out of range: matched as a word in the name instead
    ["4", "Instroom 2024"],
    ["2024", "Instroom 2024"],
    ["0", "Instroom 2023"],
    ["INSTROOM", "Instroom 2023"],
    ["2023", "Instroom 2023"],
    ["xyz", undefined],
  ])("%s → %s", (resource, want) => {
    expect(pickResource(rs, resource)?.name).toBe(want as string);
  });
  test("a number picks a resource without a name", () => {
    expect(pickResource(rs, "3")).toBe(rs[2] as never);
  });
});

describe("catalog fields", () => {
  test.each([
    ["csv", "CSV"],
    [" wfs ", "WFS_SRVC"],
    ["map", "MAP_SRVC"],
    ["WMS_SRVC", "WMS_SRVC"],
    ["rdf xml", "RDF_XML"],
    ["tar  xz", "TAR_XZ"],
    ["geo-json", "GEOJSON"],
    ["*:(x)", "X"],
    ["  ", ""],
  ])("formatCode(%p) → %p", (raw, want) => {
    expect(formatCode(raw)).toBe(want);
  });
  const AR = "http://publications.europa.eu/resource/authority/access-right/";
  const ST = "http://data.overheid.nl/status/";
  test.each([
    ["nothing known", {}, null],
    ["public and available", { access_rights: `${AR}PUBLIC`, dataset_status: `${ST}beschikbaar` }, null],
    ["non-public", { access_rights: `${AR}NON_PUBLIC` }, "niet publiek"],
    ["restricted", { access_rights: `${AR}RESTRICTED` }, "beperkt"],
    ["planned", { dataset_status: `${ST}gepland` }, "status gepland"],
    ["non-public and unavailable", { access_rights: `${AR}NON_PUBLIC`, dataset_status: `${ST}niet_beschikbaar` }, "niet publiek, status niet beschikbaar"],
  ])("closedReason: %s", (_, d, want) => {
    expect(closedReason(d)).toBe(want);
  });
});
