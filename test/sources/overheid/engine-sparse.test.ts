// A field no fetched feature carries may be empty everywhere or misspelled. In select, order and agg: a note. In a
// filter it would give a confident count: an input error, or no total when the features cannot tell.
import { describe, expect, test } from "bun:test";
import { finish, type Fetched } from "../../../src/sources/overheid/features.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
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

  test.each([
    ["rows", spec({})],
    ["a count", spec({ count: true })],
    ["a group", spec({ group: ["g"] })],
    ["geo", spec({ geo: true })],
  ])("a filter on it after a complete scan is an input error with the fields (%s)", (_name, s) => {
    for (const f of ["leeg<1", "leeg!=1"]) expect(() => finish(fetched, s, [parseCond(f)])).toThrow(/unknown field 'leeg'/);
    expect(() => finish(fetched, s, [parseCond("leeg=1")])).toThrow(ToolInputError);
  });

  test.each([
    ["a cut scan", { ...fetched, complete: false, capped: true }, "g!=x"],
    ["no features", { ...fetched, feats: [] }, "g!=x"],
  ])("%s: a filter that cannot be judged gives no total and says so first", (name, f, other) => {
    for (const s of [spec({ count: true }), spec({ group: ["g"] }), spec({}), spec({ geo: true })]) {
      const r = finish(f, s, [parseCond("leeg!=1"), parseCond(other)]);
      expect(r.totaal).toBeUndefined();
      expect(r.totaalMinimaal).toBeUndefined();
      expect(r.let?.[0]).toContain("'leeg'");
      if (name === "no features") expect(r.rijen).toEqual([]);
    }
  });

  test("a declared field in a filter is judged as usual", () => {
    expect(finish({ ...fetched, velden: ["leeg"] }, spec({ count: true }), [parseCond("leeg=1")])).toMatchObject({ totaal: 0 });
  });

  test("a declared field gets no note", () => {
    expect(finish({ ...fetched, velden: ["leeg"] }, spec({ select: ["leeg"] }), []).let).toBeUndefined();
  });

  test("no features: nothing to judge by, no note", () => {
    expect(finish({ ...fetched, feats: [] }, spec({ select: ["leeg"] }), []).let).toBeUndefined();
  });

  test("a grouped order on no group column or aggregate stays an error", () => {
    expect(() => finish(fetched, spec({ group: ["g"], order: { veld: "leeg", desc: true } }), [])).toThrow(/unknown field 'leeg'/);
  });
});
