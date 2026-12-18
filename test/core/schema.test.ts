import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Option, Schema, SchemaIssue } from "effect";
import {
  boolDefault,
  inputJsonSchema,
  int,
  intDefault,
  oneOf,
  oneOfDefault,
  optBool,
  optInt,
  optNum,
  optNumList,
  optOneOf,
  optStr,
  optStrList,
  str,
  strDefault,
  strList,
} from "../../src/core/schema.ts";
import { defineTool } from "../../src/core/tool.ts";
import { expectParity, snapshotTool } from "../support/parity.ts";

// rechtspraak_search's 0.2.0 input, rebuilt with the helpers (the real tool moves in Task 18)
const searchParameters = Schema.Struct({
  court: optStrList("Court(s), OR: code (HR, RBAMS), name, place or group (rechtbanken, tucht).", { item: { min: 1 } }),
  area: optStrList("Legal area(s), OR; main areas include sub-areas.", { item: { min: 1 } }),
  type: optOneOf("conclusie = A-G opinion (HR becomes PHR).", ["uitspraak", "conclusie"]),
  date: optStr("Decision date: 2024, 2024-03-15, a..b or 2024.."),
  modified: optStr("Modified since (2026-12-01) or a..b."),
  ljn: optStr("Old LJN (AA1005); add includeWithoutText."),
  includeWithoutText: boolDefault("Also ECLIs without text (tuchtrecht, old).", false),
  summaryRegex: optStr("Words or phrases joined by |, no regex; scans summaries of scanPages x 1000 hits."),
  limit: intDefault("Hits to return.", 20, { min: 1, max: 5000 }),
  offset: intDefault("Pass `volgende` to continue.", 0, { min: 0 }),
  oldestFirst: boolDefault("Oldest-modified first.", false),
  scanPages: optInt("Pages of 1000 to scan (default 3).", { min: 1, max: 5 }),
  withMetadata: boolDefault("Add areas, procedures, relaties (+1 request per hit).", false),
});

const search = defineTool({
  name: "rechtspraak_search",
  title: "Search Dutch court rulings",
  description:
    "Find published Dutch court rulings by court, area, date, type, modified date or LJN; newest-modified first. No full-text, party or judge filter: narrow, then summaryRegex scans summaries. Counts: rechtspraak_count. Returns totaal, volgende, filters (check them), uitspraken.",
  parameters: searchParameters,
  readOnly: true,
  handler: () => Effect.succeed(null),
});

/** The tools/list entry McpServer builds for a read-only, open-world tool (fields in its order). */
function listEntry(): unknown {
  return {
    name: search.name,
    title: search.title,
    description: search.description,
    inputSchema: inputJsonSchema(search.parameters),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  };
}

function decode<S extends Schema.Top & { readonly DecodingServices: never }>(s: S, input: unknown) {
  return Schema.decodeUnknownExit(s)(input);
}

describe("schema helpers", () => {
  test("rechtspraak_search rebuilt with the helpers: parity with 0.2.0; input schema no larger than zod's", () => {
    expectParity(search);
    const zod = snapshotTool("rechtspraak_search");
    expect(JSON.stringify(inputJsonSchema(search.parameters)).length).toBeLessThanOrEqual(JSON.stringify(zod.inputSchema).length);
    // the spec's 1 890 bytes is not reachable: McpSchema always adds destructiveHint and idempotentHint (the duplicate
    // annotations.title is dropped, src/app/mcp/toolkit.ts); measured with McpTest: 1 973 bytes, zod 1 955
    expect(JSON.stringify(listEntry()).length).toBeLessThanOrEqual(JSON.stringify(zod).length + 20);
  });

  test("every helper sets the description", () => {
    const s = Schema.Struct({
      a: str("A"),
      b: optStr("B"),
      c: int("C"),
      d: optInt("D"),
      e: intDefault("E", 1),
      f: boolDefault("F", true),
      g: oneOf("G", ["x", "y"]),
      h: optOneOf("H", ["x", "y"]),
      i: oneOfDefault("I", ["x", "y"], "y"),
      j: strList("J"),
      k: optStrList("K"),
    });
    const props = inputJsonSchema(s).properties as Record<string, { description?: string }>;
    for (const [k, v] of Object.entries(props)) expect(v.description).toBe(k.toUpperCase());
  });

  test("optional helpers use optionalKey: no anyOf with null, not required", () => {
    const s = Schema.Struct({ a: optStr("A"), b: optInt("B"), c: optOneOf("C", ["x", "y"]), d: optStrList("D"), e: str("E") });
    const json = inputJsonSchema(s);
    expect(JSON.stringify(json)).not.toContain("anyOf");
    expect(json.required).toEqual(["e"]);
    expect(Exit.isSuccess(decode(s, { e: "x" }))).toBe(true);
    // optionalKey: a present undefined is not "absent"
    expect(Exit.isFailure(decode(s, { e: "x", a: undefined }))).toBe(true);
  });

  test("intDefault decodes {} to the default, rejects 0, shows default in JSON Schema", () => {
    const s = Schema.Struct({ limit: intDefault("Hits to return.", 20, { min: 1, max: 3000 }) });
    expect(decode(s, {})).toEqual(Exit.succeed({ limit: 20 }));
    expect(Exit.isFailure(decode(s, { limit: 0 }))).toBe(true);
    expect(Exit.isFailure(decode(s, { limit: 3001 }))).toBe(true);
    expect(Exit.isFailure(decode(s, { limit: 1.5 }))).toBe(true);
    expect(inputJsonSchema(s).properties).toEqual({
      limit: { type: "integer", minimum: 1, maximum: 3000, description: "Hits to return.", default: 20 },
    });
  });

  test("boolDefault and oneOfDefault apply their defaults", () => {
    const s = Schema.Struct({ b: boolDefault("B", false), o: oneOfDefault("O", ["a", "b"], "b") });
    expect(decode(s, {})).toEqual(Exit.succeed({ b: false, o: "b" }));
    expect(Exit.isFailure(decode(s, { o: "c" }))).toBe(true);
  });

  test("str: min length and pattern are checked and exported", () => {
    const s = Schema.Struct({ year: str("Year.", { min: 4, pattern: /^\d{4}$/ }) });
    expect(Exit.isSuccess(decode(s, { year: "2024" }))).toBe(true);
    expect(Exit.isFailure(decode(s, { year: "24x4" }))).toBe(true);
    expect(inputJsonSchema(s).properties).toEqual({ year: { type: "string", minLength: 4, pattern: "^\\d{4}$", description: "Year." } });
  });

  test("strList: minItems and item checks", () => {
    const s = Schema.Struct({ ecli: strList("ECLIs.", { min: 1, item: { min: 1 } }) });
    expect(Exit.isFailure(decode(s, { ecli: [] }))).toBe(true);
    expect(Exit.isFailure(decode(s, { ecli: [""] }))).toBe(true);
    expect(Exit.isSuccess(decode(s, { ecli: ["ECLI:NL:HR:2024:1"] }))).toBe(true);
    expect(inputJsonSchema(s).properties).toEqual({
      ecli: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, description: "ECLIs." },
    });
  });

  test("strList: maxItems", () => {
    const s = Schema.Struct({ l: strList("L.", { min: 1, max: 2 }) });
    expect(Exit.isSuccess(decode(s, { l: ["a", "b"] }))).toBe(true);
    expect(Exit.isFailure(decode(s, { l: ["a", "b", "c"] }))).toBe(true);
    expect(inputJsonSchema(s).properties).toEqual({ l: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 2, description: "L." } });
  });

  test("optBool: optional boolean, described, no default", () => {
    const s = Schema.Struct({ geo: optBool("Geo.") });
    expect(decode(s, {})).toEqual(Exit.succeed({}));
    expect(decode(s, { geo: true })).toEqual(Exit.succeed({ geo: true }));
    expect(Exit.isFailure(decode(s, { geo: "yes" }))).toBe(true);
    expect(inputJsonSchema(s).properties).toEqual({ geo: { type: "boolean", description: "Geo." } });
    expect(inputJsonSchema(s).required ?? []).toEqual([]);
  });

  test("optNumList: finite numbers only, item count bounds exported as minItems/maxItems", () => {
    const s = Schema.Struct({ bbox: optNumList("Box.", { min: 4, max: 4 }) });
    expect(decode(s, { bbox: [4.8, 52.3, 5, 52.4] })).toEqual(Exit.succeed({ bbox: [4.8, 52.3, 5, 52.4] }));
    expect(Exit.isFailure(decode(s, { bbox: [1, 2, 3] }))).toBe(true);
    expect(Exit.isFailure(decode(s, { bbox: [1, 2, 3, 4, 5] }))).toBe(true);
    expect(Exit.isFailure(decode(s, { bbox: [1, 2, 3, Number.POSITIVE_INFINITY] }))).toBe(true);
    expect(Exit.isFailure(decode(s, { bbox: [1, 2, 3, Number.NaN] }))).toBe(true);
    expect(inputJsonSchema(s).properties).toEqual({ bbox: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "Box." } });
  });

  test("Review Focus 1 (decode side): unknown properties are ignored", () => {
    expect(decode(searchParameters, { court: ["HR"], bogus: 1 })).toEqual(
      Exit.succeed({ court: ["HR"], includeWithoutText: false, limit: 20, offset: 0, oldestFirst: false, withMetadata: false }),
    );
  });
});

describe("trim (zod's .trim())", () => {
  const s = Schema.Struct({
    a: str("A field.", { min: 1, trim: true }),
    b: optStr("B field.", { pattern: /^\d{4}$/, trim: true }),
    c: strDefault("C field.", "dflt", { trim: true }),
  });
  function decode(input: unknown): Exit.Exit<unknown, unknown> {
    return Schema.decodeUnknownExit(s as unknown as Schema.Decoder<unknown>)(input);
  }
  test("the handler gets the trimmed value; min and pattern judge it trimmed", () => {
    const ok = decode({ a: " x ", b: " 2024 ", c: "  y " });
    expect(Exit.isSuccess(ok) ? ok.value : undefined).toEqual({ a: "x", b: "2024", c: "y" });
    expect(Exit.isSuccess(decode({ a: "x" })) && (decode({ a: "x" }) as Exit.Success<unknown>).value).toEqual({ a: "x", c: "dflt" });
    expect(Exit.isFailure(decode({ a: "  " }))).toBe(true);
    expect(Exit.isFailure(decode({ a: "x", b: " 24 " }))).toBe(true);
  });
  test("the JSON Schema is the same as without trim", () => {
    const plain = Schema.Struct({ a: str("A field.", { min: 1 }), b: optStr("B field.", { pattern: /^\d{4}$/ }), c: strDefault("C field.", "dflt") });
    expect(inputJsonSchema(s)).toEqual(inputJsonSchema(plain));
  });
});

describe("refine (zod's .refine())", () => {
  const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();
  const DAY = { pattern: /^\d{4}-\d{2}-\d{2}$/, message: "expected YYYY-MM-DD", refine: { test: (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && s !== "2026-02-30", message: "not a real calendar date" } };
  const s = Schema.Struct({ d: optStr("Day.", DAY) });
  function messages(input: unknown): string[] {
    const exit = Schema.decodeUnknownExit(s as unknown as Schema.Decoder<unknown>)(input, { errors: "all" });
    if (Exit.isSuccess(exit)) return [];
    const err = Cause.findErrorOption(exit.cause);
    return Option.isSome(err) && Schema.isSchemaError(err.value) ? formatIssues(err.value.issue).issues.map((i) => i.message) : ["?"];
  }
  test("its message, also next to a failed pattern (both, as zod reported them)", () => {
    expect(messages({ d: "2026-02-28" })).toEqual([]);
    expect(messages({ d: "2026-02-30" })).toEqual(["not a real calendar date"]);
    expect(messages({ d: "10-12-2026" })).toEqual(["expected YYYY-MM-DD", "not a real calendar date"]);
  });
  test("adds nothing to the JSON Schema", () => {
    const plain = Schema.Struct({ d: optStr("Day.", { pattern: DAY.pattern, message: DAY.message }) });
    expect(inputJsonSchema(s)).toEqual(inputJsonSchema(plain));
  });
});

describe("optNum", () => {
  const S = Schema.Struct({ km: optNum("Kilometre.", { min: 0, max: 400 }) });
  test("decimals within range decode; out of range, NaN and strings fail; absent is fine", () => {
    expect(Exit.isSuccess(decode(S, { km: 45.3 }))).toBe(true);
    expect(Exit.isSuccess(decode(S, {}))).toBe(true);
    expect(Exit.isFailure(decode(S, { km: 401 }))).toBe(true);
    expect(Exit.isFailure(decode(S, { km: Number.NaN }))).toBe(true);
    expect(Exit.isFailure(decode(S, { km: "45" }))).toBe(true);
  });
  test("JSON Schema: number with bounds and description, not required", () => {
    const js = inputJsonSchema(S) as { properties: { km: Record<string, unknown> }; required?: string[] };
    expect(js.properties.km).toMatchObject({ type: "number", description: "Kilometre.", minimum: 0, maximum: 400 });
    expect(js.required ?? []).not.toContain("km");
  });
});
