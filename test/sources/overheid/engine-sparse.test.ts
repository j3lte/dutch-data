// A field no fetched feature carries may be empty everywhere or misspelled: without a complete field list the answer
// comes with a note, never an input error.
import { describe, expect, test } from "bun:test";
import { finish, type Fetched } from "../../../src/sources/overheid/features.ts";
import { parseCond, type Spec } from "../../../src/sources/overheid/spec.ts";

function spec(x: Partial<Spec>): Spec {
  return { filters: [], limit: 25, ...x };
}

const feats = [
  { id: 1, properties: { g: "a" }, geometry: null },
  { id: 2, properties: { g: "b" }, geometry: null },
];
const fetched: Fetched = { request: "r", laag: "l", feats, complete: true, capped: false };
const NOTE = /veld 'leeg' staat op geen van de 2 doorzochte features/;

describe("a field on no fetched feature", () => {
  test.each([
    ["select", spec({ select: ["g", "leeg"] }), 2],
    ["order", spec({ order: { veld: "leeg", desc: false } }), 2],
    ["group", spec({ group: ["leeg"] }), 1],
    ["agg", spec({ group: ["g"], agg: { fn: "sum", veld: "leeg" } }), 2],
    ["geo select", spec({ geo: true, select: ["leeg"] }), 2],
  ])("%s: rows with a note", (_name, s, n) => {
    const r = finish(fetched, s, s.filters);
    expect(r.rijen).toHaveLength(n);
    expect(r.let?.join(" ")).toMatch(NOTE);
  });

  test.each([false, true])("filter: no row passes, with a note that lists the fields (geo %p)", (geo) => {
    const r = finish(fetched, spec({ geo }), [parseCond("leeg=1")]);
    expect(r.rijen).toEqual([]);
    expect(r.let?.join(" ")).toMatch(NOTE);
    expect(r.let?.join(" ")).toContain("id, g");
  });

  test("a declared field gets no note", () => {
    expect(finish({ ...fetched, velden: ["leeg"] }, spec({ select: ["leeg"] }), []).let).toBeUndefined();
  });

  test("no features: nothing to judge by, no note", () => {
    expect(finish({ ...fetched, feats: [] }, spec({ select: ["leeg"] }), [parseCond("leeg=1")]).let).toBeUndefined();
  });

  test("a grouped order on no group column or aggregate stays an error", () => {
    expect(() => finish(fetched, spec({ group: ["g"], order: { veld: "leeg", desc: true } }), [])).toThrow(/unknown field 'leeg'/);
  });
});
