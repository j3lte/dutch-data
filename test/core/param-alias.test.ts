import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { normalizeArgs, paramHints } from "../../src/core/param-alias.ts";
import { commaLists, inputJsonSchema, optBool, optStr, optStrList, optNumList, str, strList } from "../../src/core/schema.ts";

const tableSchema = inputJsonSchema(Schema.Struct({ table: str("Table."), all: Schema.optionalKey(Schema.Boolean) }));
const lawSchema = inputJsonSchema(Schema.Struct({ wet: str("Law."), zoekterm: optStr("Words.") }));
const listSchema = inputJsonSchema(Schema.Struct({ ecli: strList("ECLIs."), ids: optNumList("Ids."), tags: optStrList("Tags.") }));
const roadSchema = inputJsonSchema(Schema.Struct({ wegnummer: str("Road."), km: optStr("Km.") }));
const twoRequired = inputJsonSchema(Schema.Struct({ a: str("A."), b: str("B.") }));
const noProps = { type: "object" };

describe("normalizeArgs", () => {
  test.each<[string, unknown, unknown, unknown]>([
    ["renames an alias", tableSchema, { id: "85036NED" }, { table: "85036NED" }],
    ["renames the camelCase alias", tableSchema, { tableId: "85036NED" }, { table: "85036NED" }],
    ["renames the snake_case alias", tableSchema, { table_id: "85036NED" }, { table: "85036NED" }],
    ["drops an alias with the same value", tableSchema, { table: "x", id: "x" }, { table: "x" }],
    ["keeps an alias with a different value", tableSchema, { table: "x", id: "y" }, { table: "x", id: "y" }],
    ["keeps a value of the wrong type", tableSchema, { id: true }, { id: true }],
    ["keeps a key that is no alias", tableSchema, { table: "x", foo: 1 }, { table: "x", foo: 1 }],
    ["wraps a single string for a string list", listSchema, { ecli: "ECLI:NL:HR:2019:2007" }, { ecli: ["ECLI:NL:HR:2019:2007"] }],
    ["wraps a single number for a number list", listSchema, { ecli: [], ids: 5 }, { ecli: [], ids: [5] }],
    ["leaves an array alone", listSchema, { ecli: ["a", "b"] }, { ecli: ["a", "b"] }],
    ["leaves a number for a string list alone", listSchema, { ecli: 5 }, { ecli: 5 }],
    ["leaves a no-properties schema alone", noProps, { id: "x", a: 1 }, { id: "x", a: 1 }],
  ])("%s", (_, schema, input, expected) => {
    expect(normalizeArgs(schema, input)).toEqual(expected);
  });

  describe("guessed names", () => {
    const regions = inputJsonSchema(Schema.Struct({ regions: optStrList("Regions.") }));
    const period = inputJsonSchema(Schema.Struct({ period: optStr("Period.") }));
    const odata = inputJsonSchema(Schema.Struct({ where: optStr("Where."), select: optStr("Select.") }));
    const locatie = inputJsonSchema(Schema.Struct({ locatie: optStr("Place.") }));
    const location = inputJsonSchema(Schema.Struct({ location: optStr("Place.") }));
    const both = inputJsonSchema(Schema.Struct({ region: optStr("R."), regions: optStrList("Rs.") }));
    const category = inputJsonSchema(Schema.Struct({ category: optStr("Category.") }));
    const categoryQuestion = inputJsonSchema(Schema.Struct({ category: optStr("Category."), question: optStr("Question.") }));
    const limit = inputJsonSchema(Schema.Struct({ limit: Schema.optionalKey(Schema.Number) }));

    test.each<[string, unknown, unknown, unknown]>([
      ["region -> regions (single wrapped)", regions, { region: "Zwolle" }, { regions: ["Zwolle"] }],
      ["year -> period (string)", period, { year: "2024" }, { period: "2024" }],
      ["year as a number on a string period becomes its string", period, { year: 2024 }, { period: "2024" }],
      ["year as a number next to the same period is dropped", period, { period: "2024", year: 2024 }, { period: "2024" }],
      ["$where -> where", odata, { $where: "a = 1" }, { where: "a = 1" }],
      ["$select -> select", odata, { $select: "a" }, { select: "a" }],
      ["location -> locatie", locatie, { location: "Zwolle" }, { locatie: "Zwolle" }],
      ["locatie -> location", location, { locatie: "Zwolle" }, { location: "Zwolle" }],
      ["crimeType -> category", category, { crimeType: "inbraak" }, { category: "inbraak" }],
      ["query -> category on a schema with category only", category, { query: "inbraak" }, { category: "inbraak" }],
      ["query stays on a schema with category and question", categoryQuestion, { query: "x" }, { query: "x" }],
      ["$limit -> limit", limit, { $limit: 5 }, { limit: 5 }],
      ["municipality -> regions (single wrapped)", regions, { municipality: "Zwolle" }, { regions: ["Zwolle"] }],
      ["both region and regions: no alias applies", both, { region: "x" }, { region: "x" }],
    ])("%s", (_, schema, input, expected) => {
      expect(normalizeArgs(schema, input)).toEqual(expected);
    });

    test("year that does not fit period names it in the hint", () => {
      expect(paramHints(period, { year: true })).toEqual(["`year` is not a parameter of this tool. Did you mean `period`?"]);
    });
  });

  describe("a number or a list for a string parameter", () => {
    const params = Schema.Struct({
      period: optStr("Period."),
      regions: optStr("Names or codes, comma list.", { trim: true, commaList: true }),
      naam: optStr("One name."),
      limit: Schema.optionalKey(Schema.Int),
      flag: optBool("A flag."),
    });
    const schema = inputJsonSchema(params);
    const lists = commaLists(params);

    test.each<[string, unknown, unknown]>([
      ["a whole number becomes its digits", { period: 2024 }, { period: "2024" }],
      ["digits are kept as typed, no leading zero added", { naam: 363 }, { naam: "363" }],
      ["a number parameter keeps its number", { limit: 5 }, { limit: 5 }],
      ["a fraction stays", { period: 2024.5 }, { period: 2024.5 }],
      ["a number too large to be exact stays", { period: 2 ** 60 }, { period: 2 ** 60 }],
      ["a boolean stays", { period: true }, { period: true }],
      ["a list joins for a comma list", { regions: ["Utrecht (PV)", "Zwolle"] }, { regions: "Utrecht (PV),Zwolle" }],
      ["a list joins through an alias too", { region: ["Ede", "Zwolle"] }, { regions: "Ede,Zwolle" }],
      ["a list with a comma inside an item stays", { regions: ["Nuenen, Gerwen", "Ede"] }, { regions: ["Nuenen, Gerwen", "Ede"] }],
      ["a list with a number stays", { regions: ["Ede", 1] }, { regions: ["Ede", 1] }],
      ["an empty list stays", { regions: [] }, { regions: [] }],
      ["a list for one name stays", { naam: ["Ede", "Zwolle"] }, { naam: ["Ede", "Zwolle"] }],
    ])("%s", (_, input, expected) => {
      expect(normalizeArgs(schema, input, lists)).toEqual(expected);
    });

    test("empty items of a list are dropped, not joined as `a,,b`", () => {
      expect(normalizeArgs(schema, { regions: ["Ede", "", "  ", "Zwolle"] }, lists)).toEqual({ regions: "Ede,Zwolle" });
      expect(normalizeArgs(schema, { regions: ["", " "] }, lists)).toEqual({ regions: ["", " "] });
    });

    test("a list that cannot be joined gets a hint that says why", () => {
      const hints = (regions: unknown) => paramHints(schema, normalizeArgs(schema, { regions }, lists), lists);
      expect(hints(["Nuenen, Gerwen", "Ede"])).toEqual(["`regions` takes one string, comma list: the item `Nuenen, Gerwen` holds a comma itself, which would split it. Use its code."]);
      expect(hints(Array.from({ length: 300 }, () => "Amsterdam"))).toEqual(["`regions` takes one string, comma list, of at most 2000 characters: send fewer items."]);
      expect(hints(["Ede", "Zwolle"])).toEqual([]);
      expect(paramHints(schema, { naam: ["a,b"] }, lists)).toEqual([]);
    });

    test("marking a comma list adds nothing to the schema", () => {
      const plain = Schema.Struct({ a: optStr("Plain, comma list.") });
      const marked = Schema.Struct({ a: optStr("Plain, comma list.", { commaList: true }) });
      expect(inputJsonSchema(marked)).toEqual(inputJsonSchema(plain));
    });

    test("the mark is on the field, not on its description", () => {
      const marked = Schema.Struct({
        a: str("Same words.", { commaList: true }),
        b: optStr("Same words."),
        c: str("Checked.", { min: 1, trim: true, commaList: true }),
      });
      expect([...commaLists(marked)].sort()).toEqual(["a", "c"]);
    });
  });

  test("an alias for a list property wraps the renamed single value", () => {
    const schema = inputJsonSchema(Schema.Struct({ document: strList("Docs.") }));
    expect(normalizeArgs(schema, { id: "d1" })).toEqual({ document: ["d1"] });
  });

  test("an ambiguous alias (two canonical names present in the schema) stays", () => {
    const schema = inputJsonSchema(Schema.Struct({ table: str("T."), document: str("D.") }));
    expect(normalizeArgs(schema, { id: "x" })).toEqual({ id: "x" });
  });

  test("never mutates the caller's input", () => {
    const input = { id: "x" };
    normalizeArgs(tableSchema, input);
    expect(input).toEqual({ id: "x" });
  });

  test("a non-object input is returned as is", () => {
    expect(normalizeArgs(tableSchema, "x")).toBe("x");
    expect(normalizeArgs(tableSchema, null)).toBe(null);
    expect(normalizeArgs(tableSchema, [1])).toEqual([1]);
  });
});

describe("paramHints", () => {
  test("an alias next to its canonical name", () => {
    expect(paramHints(lawSchema, { wet: "Awb", bwb_id: "BWBR1" })).toEqual(["`bwb_id` is another name for `wet`: send only `wet`."]);
  });

  test("an alias whose type did not fit names the canonical parameter", () => {
    expect(paramHints(tableSchema, { id: 5 })).toEqual(["`id` is not a parameter of this tool. Did you mean `table`?"]);
  });

  test("a near name", () => {
    expect(paramHints(lawSchema, { wet: "Awb", zoekterms: "x" })).toEqual(["`zoekterms` is not a parameter of this tool. Did you mean `zoekterm`?"]);
  });

  test("nothing near: all parameters", () => {
    expect(paramHints(lawSchema, { wet: "Awb", foo: 1 })).toEqual(["`foo` is not a parameter of this tool. Parameters: wet, zoekterm."]);
  });

  test("the one missing required parameter that the value fits is offered", () => {
    expect(paramHints(roadSchema, { pattern: "A13" })).toEqual(["`pattern` is not a parameter of this tool. Did you mean `wegnummer`?"]);
  });

  test("a value that does not fit the missing required parameter gets the parameter list", () => {
    expect(paramHints(roadSchema, { pattern: 13 })).toEqual(["`pattern` is not a parameter of this tool. Parameters: wegnummer, km."]);
  });

  test("two missing required parameters: no guess", () => {
    expect(paramHints(twoRequired, { foo: "x" })).toEqual(["`foo` is not a parameter of this tool. Parameters: a, b."]);
  });

  test("known keys give no hint", () => {
    expect(paramHints(lawSchema, { wet: "Awb", zoekterm: "x" })).toEqual([]);
  });

  test("a no-properties schema gives no hint", () => {
    expect(paramHints(noProps, { foo: 1 })).toEqual([]);
  });
});
