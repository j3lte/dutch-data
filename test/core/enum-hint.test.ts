import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { enumHints } from "../../src/core/enum-hint.ts";
import { inputJsonSchema, int, oneOf, oneOfDefault, optOneOf, str, strList } from "../../src/core/schema.ts";

const LEVELS = ["nederland", "landsdeel", "gemeente", "wijk"] as const;
const KINDS = ["motie", "amendement"] as const;

const schema = inputJsonSchema(
  Schema.Struct({
    level: oneOf("Level.", LEVELS),
    maybe: optOneOf("Optional level.", LEVELS),
    dflt: oneOfDefault("Level with a default.", LEVELS, "wijk"),
    name: str("A name."),
    limit: int("A limit."),
    tags: strList("Free tags."),
    kinds: Schema.Array(Schema.Literals(KINDS)),
    filters: Schema.Array(Schema.Struct({ kind: oneOf("Kind.", KINDS), by: str("By.") })),
    nested: Schema.Struct({ level: oneOf("Level.", LEVELS) }),
    either: Schema.Union([Schema.Literals(["red", "green"]), Schema.Number]),
    anyText: Schema.Union([Schema.Literals(["red", "green"]), Schema.String]),
  }),
);

const OK = { level: "wijk", name: "x", limit: 1, kinds: [], filters: [], nested: { level: "wijk" }, either: 1, anyText: "x", tags: [] };

describe("enumHints", () => {
  test("a flat field: case and plural", () => {
    expect(enumHints(schema, { ...OK, level: "Gemeente" })).toEqual(['Did you mean "gemeente"?']);
    expect(enumHints(schema, { ...OK, maybe: "gemeenten" })).toEqual(['Did you mean "gemeente"?']);
    expect(enumHints(schema, { ...OK, dflt: "wijkk" })).toEqual(['Did you mean "wijk"?']);
  });

  test("a tie names both", () => {
    const tie = inputJsonSchema(Schema.Struct({ s: oneOf("S.", ["cut", "cot", "dog"]) }));
    expect(enumHints(tie, { s: "cat" })).toEqual(['Did you mean "cut" or "cot"?']);
  });

  test("a nested field names its path when two fields are wrong", () => {
    expect(enumHints(schema, { ...OK, level: "gemeenten", nested: { level: "landsdeell" } })).toEqual([
      'level: did you mean "gemeente"?',
      'nested.level: did you mean "landsdeel"?',
    ]);
  });

  test("a single nested bad field gets the short form", () => {
    expect(enumHints(schema, { ...OK, nested: { level: "landsdeell" } })).toEqual(['Did you mean "landsdeel"?']);
  });

  test("array items and objects in arrays", () => {
    expect(enumHints(schema, { ...OK, kinds: ["motie", "amendment"] })).toEqual(['Did you mean "amendement"?']);
    expect(enumHints(schema, { ...OK, filters: [{ kind: "motie", by: "a" }, { kind: "Moties", by: "b" }] })).toEqual(['Did you mean "motie"?']);
    expect(enumHints(schema, { ...OK, filters: [{ kind: "Moties", by: "a" }], level: "wijkk" })).toEqual([
      'level: did you mean "wijk"?',
      'filters.0.kind: did you mean "motie"?',
    ]);
  });

  test("anyOf with an enum branch and a number branch", () => {
    expect(enumHints(schema, { ...OK, either: "gren" })).toEqual(['Did you mean "green"?']);
    expect(enumHints(schema, { ...OK, either: "green" })).toEqual([]);
  });

  test("a wrong type on an int field gives no hint", () => {
    expect(enumHints(schema, { ...OK, limit: "ten" })).toEqual([]);
    expect(enumHints(schema, { ...OK, level: 5 })).toEqual([]);
  });

  test("a valid enum value gives no hint while another field is wrong", () => {
    expect(enumHints(schema, { ...OK, level: "wijk", limit: "ten" })).toEqual([]);
    expect(enumHints(schema, { ...OK, level: "wijk", name: 5 })).toEqual([]);
  });

  test("a free string, a string branch next to an enum, or an unknown key gives no hint", () => {
    expect(enumHints(schema, { ...OK, name: "gemeenten", tags: ["gemeenten"], anyText: "gren", extra: "gemeenten" })).toEqual([]);
  });

  test("a value nothing is near gives no hint", () => {
    expect(enumHints(schema, { ...OK, level: "municipality" })).toEqual([]);
  });

  test("odd input never throws", () => {
    for (const input of [null, undefined, 5, "x", [], { filters: "x", nested: null, kinds: { a: 1 } }]) expect(enumHints(schema, input)).toEqual([]);
    for (const odd of [null, undefined, 5, {}, { properties: null }]) expect(enumHints(odd, { level: "Gemeente" })).toEqual([]);
  });
});
