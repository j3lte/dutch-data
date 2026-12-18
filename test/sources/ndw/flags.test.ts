import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { parseFlags } from "../../../src/sources/ndw/flags.ts";

describe("parseFlags", () => {
  const spec = { zoek: "string", limit: "number", km: "number" } as const;

  test("values by kind; --help", () => {
    expect(parseFlags(["--zoek", "Breda", "--limit", "5", "--km", "-1", "-h"], spec, "USAGE")).toEqual({ zoek: "Breda", limit: 5, km: -1, help: true });
  });

  test("a flag where a string value should be is a missing value, not the value", () => {
    const e = parseFlags(["--zoek", "--limit", "5"], spec, "USAGE");
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toStartWith("--zoek needs a value");
  });
});
