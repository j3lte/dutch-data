/** Upstream JSON parsing (src/lib/json.ts). */
import { describe, expect, test } from "bun:test";
import { UpstreamError } from "../../src/errors.ts";
import { parseJson } from "../../src/lib/json.ts";

describe("parseJson", () => {
  test.each([
    ['{"a":1}', { a: 1 }],
    ["[1,2]", [1, 2]],
    ["null", null],
  ])("%s", (text, want) => {
    expect(parseJson(text, "https://example.org/x", "src", 200)).toEqual(want);
  });
  test.each(["<html>502 Bad Gateway</html>", "", "{"])("%j → UpstreamError naming the host", (text) => {
    let err: unknown;
    try {
      parseJson(text, "https://api.example.org/v1/x?q=1", "src", 502);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UpstreamError);
    const u = err as UpstreamError;
    expect([u.source, u.status, u.message, u.url]).toEqual(["src", 502, "invalid JSON from api.example.org", "https://api.example.org/v1/x?q=1"]);
  });
});
