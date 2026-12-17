/** OData builders (src/lib/odata.ts): literals and filters, query strings, error messages. GET and paging on Upstream are
 * tested in test/core/odata.test.ts. */
import { describe, expect, test } from "bun:test";
import { and, lit, odataMessage, or, qs } from "../../src/lib/odata.ts";

describe("query building", () => {
  test("lit escapes quotes; and/or join clauses", () => {
    expect(lit("'s-Hertogenbosch")).toBe("'''s-Hertogenbosch'");
    expect(and("a eq 1", false, undefined, null, "", "b eq 2")).toBe("a eq 1 and b eq 2");
    expect(and()).toBe("");
    expect(or(["a eq 1"])).toBe("a eq 1");
    expect(or(["a eq 1", "a eq 2"])).toBe("(a eq 1 or a eq 2)");
  });
  test("qs: encoded, empty and undefined values left out", () => {
    expect(qs({ $filter: "RegioS eq 'GM0363'", $top: 5, $skip: undefined, $select: "" })).toBe("?$filter=RegioS%20eq%20'GM0363'&$top=5");
    expect(qs({})).toBe("");
  });
});

describe("odataMessage", () => {
  test.each([
    ['{"error":{"message":"Bad filter"}}', "Bad filter"],
    ['{"odata.error":{"message":{"value":"v3 says no"}}}', "v3 says no"],
    ["Bad Request - Error in query syntax.\r\n", "Bad Request - Error in query syntax."],
    ["<html><body>500</body></html>", "(HTML error page)"],
  ])("%s", (body, want) => {
    expect(odataMessage(body)).toBe(want);
  });
});
