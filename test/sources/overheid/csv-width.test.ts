// CSV files with many columns: how wide a header may be, and rows that are shorter than it.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { csv, MAX_COLUMNS } from "../../../src/sources/overheid/csv.ts";
import type { Spec } from "../../../src/sources/overheid/spec.ts";
import { runTest } from "../../support/effect.ts";

const URL_F = "https://93.184.216.34/f.csv";

function header(columns: number): string {
  return Array.from({ length: columns }, (_, i) => `k${i}`).join(";");
}

function read(body: string, spec: Partial<Spec> = {}, maxMissing?: number) {
  return { effect: csv(URL_F, { filters: [], limit: 10, ...spec }, maxMissing), route: () => new Response(body, { headers: { "content-type": "text/csv" } }) };
}

describe("a wide CSV", () => {
  test("as many columns as a spreadsheet holds are read", async () => {
    const { effect, route } = read(`${header(MAX_COLUMNS)}\n${"1;".repeat(MAX_COLUMNS - 1)}2\n`, { select: ["k0", `k${MAX_COLUMNS - 1}`] });
    expect(await runTest(effect, { route })).toMatchObject({ totaal: 1, rijen: [{ k0: "1", [`k${MAX_COLUMNS - 1}`]: "2" }] });
  });

  test("separators inside a quoted name are no columns", async () => {
    const name = "x;".repeat(MAX_COLUMNS);
    const { effect, route } = read(`"${name}";b\n1;2\n`);
    expect(await runTest(effect, { route })).toMatchObject({ totaal: 1, rijen: [{ [name]: "1", b: "2" }] });
  });

  test.each([
    ["with rows", "\n1;2\n"],
    ["alone, without a line end", ""],
  ])("a wider header is refused as input: %s", async (_name, rest) => {
    const { effect, route } = read(`${header(MAX_COLUMNS + 1)}${rest}`);
    const e = await runTest(Effect.flip(effect), { route });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain(`more than ${MAX_COLUMNS} columns`);
  });
});

describe("rows shorter than the header", () => {
  const BODY = "a;b;c\n1\n2;x\n3;x;y\n4\n";

  test("their missing fields are empty", async () => {
    const { effect, route } = read(BODY);
    expect(await runTest(effect, { route })).toEqual({
      request: URL_F,
      totaal: 4,
      rijen: [{ a: "1", b: null, c: null }, { a: "2", b: "x", c: null }, { a: "3", b: "x", c: "y" }, { a: "4", b: null, c: null }],
    });
  });

  test.each([
    ["a row with a line end", BODY],
    ["the last row, without one", BODY.trimEnd()],
  ])("reading stops when they lack too many together, and the answer says so: %s", async (_name, body) => {
    const { effect, route } = read(body, {}, 4);
    const r = await runTest(effect, { route });
    expect(r.rijen.map((x) => x.a)).toEqual(["1", "2", "3"]);
    expect(r).not.toHaveProperty("totaal");
    expect(r.let).toEqual([expect.stringContaining("minder velden dan de kopregel")]);
  });

  test("exactly as many as allowed is a whole file", async () => {
    const { effect, route } = read(BODY, { count: true }, 5);
    expect(await runTest(effect, { route })).toEqual({ request: URL_F, totaal: 4, rijen: [] });
  });
});

test("a column named __proto__ is read like any other", async () => {
  const { effect, route } = read("__proto__;b\nx;1\ny\n");
  const r = await runTest(effect, { route });
  expect(JSON.stringify(r.rijen)).toBe('[{"__proto__":"x","b":"1"},{"__proto__":"y","b":null}]');
});
