// The parity harness itself: nested schemas (record values, property names) are compared, not skipped.
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { intDefault, str } from "../../src/core/schema.ts";
import { defineTool } from "../../src/core/tool.ts";
import { expectParity, normalizeInput, normalizeProperty } from "./parity.ts";

const PATH = "Path under datasets.cbs.nl/odata/v1 (`CBS/03759ned/Observations`), or a full opendata/dataderden.cbs.nl URL.";
const PARAMS = "OData options ($filter, $select, $top, …), object or string.";

/** cbs_raw's input with `params` values of type `value` (0.2.0: string or number). */
function cbsRaw(value: Schema.Top) {
  return defineTool({
    name: "cbs_raw",
    description: "Fake.",
    parameters: Schema.Struct({
      path: str(PATH, { min: 1 }),
      params: Schema.optionalKey(Schema.Union([Schema.Record(Schema.String, value), Schema.String]).annotate({ description: PARAMS })),
      limit: intDefault("Max rows; `afgekapt` marks a cut-off.", 500, { min: 1, max: 10_000 }),
    }),
    readOnly: true,
    handler: () => {
      throw new Error("not called");
    },
  });
}

describe("parity harness", () => {
  test("a record's value type is compared: wrong value type fails", () => {
    expect(() => expectParity(cbsRaw(Schema.Boolean))).toThrow();
    expect(() => expectParity(cbsRaw(Schema.String))).toThrow();
  });
  test("a record with the snapshot's value types passes (type list = anyOf of types; string propertyNames = none)", () => {
    expect(() => expectParity(cbsRaw(Schema.Union([Schema.String, Schema.Finite])))).not.toThrow();
  });
  test("additionalProperties and propertyNames are recursed into below the root, ignored at the root", () => {
    expect(normalizeProperty({ type: "object", additionalProperties: { type: "string", minLength: 1 } })).toEqual({ type: "object", additionalProperties: { type: "string", minLength: 1 } });
    expect(normalizeProperty({ type: "object", propertyNames: { pattern: "^a" } })).toEqual({ type: "object", propertyNames: { pattern: "^a" } });
    expect(normalizeProperty({ type: "object", propertyNames: { type: "string" } })).toEqual({ type: "object" });
    expect(normalizeProperty({ type: ["string", "number"] })).toEqual({ anyOf: [{ type: "string" }, { type: "number" }] });
    // a boolean additionalProperties says nothing about the value type
    expect(normalizeProperty({ type: "object", additionalProperties: false })).toEqual({ type: "object" });
    expect(normalizeInput({ type: "object", properties: {}, additionalProperties: { type: "string" } })).toEqual({ required: [], properties: {} });
  });
});
