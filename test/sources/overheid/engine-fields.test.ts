// A misspelled agg, order or select field is an input error with the field list, not a wrong answer.
import { describe, expect, test } from "bun:test";
import { finish } from "../../../src/sources/overheid/features.ts";
import { localQuery, type Row, type Spec } from "../../../src/sources/overheid/spec.ts";

function spec(x: Partial<Spec>): Spec {
  return { filters: [], limit: 25, ...x };
}

const rows: Row[] = [{ g: "a", v: "1" }, { g: "b", v: "2", zeldzaam: "x" }];

describe("unknown fields in the engine", () => {
  test.each([
    ["agg", spec({ group: ["g"], agg: { fn: "sum", veld: "nope" } })],
    ["count:veld", spec({ group: ["g"], agg: { fn: "count", veld: "nope" } })],
    ["order", spec({ order: { veld: "nope", desc: true } })],
    ["grouped order", spec({ group: ["g"], order: { veld: "v", desc: true } })],
    ["select", spec({ select: ["g", "nope"] })],
  ])("%s", (_name, s) => {
    expect(() => localQuery(rows.slice(0, 1), s, [])).toThrow(/unknown field '(nope|v)'/);
  });

  test("a grouped order may name a group column or the aggregate's own", () => {
    const s = { group: ["g"], agg: { fn: "sum", veld: "v" } } as const;
    expect(localQuery(rows, spec({ ...s, order: { veld: "sum_v", desc: false } }), []).rijen[0]).toEqual({ g: "a", sum_v: 1 });
    expect(localQuery(rows, spec({ ...s, order: { veld: "g", desc: true } }), []).rijen[0]).toEqual({ g: "b", sum_v: 2 });
  });

  const feats = [
    { id: 1, properties: { g: "a" }, geometry: null },
    { id: 2, properties: { g: "b", zeldzaam: "x" }, geometry: null },
  ];
  const fetched = { request: "r", laag: "l", feats, complete: true, capped: false };

  test.each([false, true])("features: a field only a later feature (or the queryables) has is known (geo %p)", (geo) => {
    expect(finish(fetched, spec({ geo, select: ["zeldzaam"], order: { veld: "zeldzaam", desc: true } }), []).rijen).toHaveLength(2);
    expect(finish({ ...fetched, velden: ["leeg"] }, spec({ geo, select: ["leeg"] }), []).rijen).toHaveLength(2);
    expect(() => finish(fetched, spec({ geo, select: ["nope"] }), [])).toThrow(/unknown field 'nope'/);
    expect(() => finish(fetched, spec({ geo, order: { veld: "nope", desc: false } }), [])).toThrow(/unknown field 'nope'/);
  });
});
