import { describe, expect, test } from "bun:test";
import { capAsUpstream, isRowCap, V3_CAP } from "../../src/lib/odata-cap.ts";

const CAP = "Error getting TypedDataSet for 'X': The given query is not allowed on this table. Please redefine your query so that it returns less than 10000 records.";

describe("v3 row cap", () => {
  test("recognises the cap message only", () => {
    expect(isRowCap(CAP)).toBe(true);
    expect(isRowCap("Could not find a property named 'x'")).toBe(false);
    expect(V3_CAP).toBe(10_000);
  });

  test("capAsUpstream is a refusal of the given source", () => {
    expect(capAsUpstream("rivm", CAP, "m")).toMatchObject({ source: "rivm", status: 500, reason: "refused" });
    expect(capAsUpstream("rivm", "Bad Request", "m")).toBeUndefined();
  });
});
