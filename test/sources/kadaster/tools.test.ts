// The tool as a client sees it: its parameters and the refusal of a day that cannot be asked about.
import { describe, expect, test } from "bun:test";
import { Exit, Schema } from "effect";
import { source } from "../../../src/sources/kadaster/index.ts";

const [tool] = source.tools;

function decode(input: Record<string, unknown>) {
  return Schema.decodeUnknownExit(tool!.parameters as unknown as Schema.Codec<unknown>)(input);
}

describe("kadaster_history", () => {
  test("the one tool of the source: read only, the address positional, and it needs the key", () => {
    expect(source.tools.map((t) => t.name)).toEqual(["kadaster_history"]);
    expect(tool).toMatchObject({ readOnly: true, positional: ["adres"] });
    expect(source.requiresEnv).toEqual(["KADASTER_BAG_API_KEY"]);
    expect(source.keys?.map((k) => k.name)).toEqual(["KADASTER_BAG_API_KEY"]);
  });

  test.each(["2012-07-01", "1850-01-01"])("a day in the past is accepted: %s", (datum) => {
    expect(Exit.isSuccess(decode({ adres: "Dam 1, Amsterdam", datum }))).toBe(true);
  });

  test.each(["2012-02-30", "2012", "yesterday", "9999-01-01"])("no real day up to today is refused: %s", (datum) => {
    const exit = decode({ adres: "Dam 1, Amsterdam", datum });
    expect(Exit.isFailure(exit)).toBe(true);
    expect(String(exit)).toContain("datum is a real day as YYYY-MM-DD, today or earlier");
  });
});
