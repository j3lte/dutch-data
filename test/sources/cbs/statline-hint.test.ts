/**
 * A refusal of a table that is too large says where the user gets CBS's own files: a selection on the StatLine page,
 * and for a Dutch v4 table the ZIP of all of it. Each address ends its line, so that it can be followed as it is.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Downloads } from "../../../src/core/downloads.ts";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/cbs/index.ts";
import type { FakeCode, FakeTable } from "../../fixtures/cbs/fake.ts";
import { runTest } from "../../support/effect.ts";
import { onServer } from "../../support/file-server.ts";
import { keepingDownloads } from "../../support/keeping-downloads.ts";
import { pagedCbs } from "../../support/paged-cbs.ts";

const LONG = 60_000;

const statline = (lang: string) =>
  `If the user wants a file: on StatLine they can select fewer than 1000000 cells and save them as CSV, with the download icon at the top right: https://opendata.cbs.nl/statline/#/CBS/${lang}/dataset/T/table`;
const ZIP = "Or the whole table as a ZIP with codes, which can be hundreds of MB: https://datasets.cbs.nl/csv/CBS/nl/T";

const V4 = { backend: "v4" } as const;
const ENGLISH = { backend: "v4", lang: "en" } as const;
type Kind = Pick<FakeTable, "backend" | "lang">;

function codes(n: number, prefix = "GM"): FakeCode[] {
  return Array.from({ length: n }, (_, i) => ({ id: `${prefix}${String(i + 1).padStart(4, "0")}`, title: "Plaats" }));
}

function table(kind: Kind, regions: number, measures: number, text = 0): FakeTable {
  return {
    id: "T",
    title: "T",
    ...kind,
    dims: [{ id: "RegioS", kind: "GeoDimension", codes: codes(regions) }],
    measures: Array.from({ length: measures }, (_, i) => ({ id: `M${i}`, title: `Maat ${i}`, ...(text ? { type: "String" as const } : {}) })),
    value: () => (text ? "y".repeat(text) : 1),
  };
}

/** A table whose rows have more columns of codes: 10,000 regions x 10 kinds of one measure are 500,000 cells. */
function kinds(kind: Kind): FakeTable {
  const t = table(kind, 10_000, 1);
  return { ...t, dims: [...t.dims, { id: "Soort", kind: "Dimension", codes: codes(10, "S") }] };
}

const QUERY = source.tools.find((x) => x.name === "cbs_query") as ToolDef;
const EVERY = { table: "T", filters: { RegioS: "*" } };

/** The refusal of one call of `cbs_query`, on a server with links or without. */
async function refusal(t: FakeTable, input: Record<string, unknown>, links: boolean): Promise<string> {
  const call = runTool(QUERY, { ...EVERY, ...input }, { decode: true, deadline: false, format: "json" });
  const outcome = await runTest(links ? Effect.provideService(call, Downloads, keepingDownloads([])) : call, { route: pagedCbs([t]) });
  expect(outcome.isError).toBe(true);
  return outcome.text;
}

/** The lines after the first two: what is wrong and what to ask less. */
const where = (text: string) => text.split("\n").slice(2);

/** The refusals of a normal answer: the table, what is asked of it, and how the refusal begins. */
const REFUSALS = [
  ["rows", (k: Kind) => table(k, 3, 1), { maxRows: 2 }, "more than maxRows 2"],
  ["values", (k: Kind) => table(k, 20_000, 11), { maxRows: 100_000 }, "this question reads about 220000 values"],
  ["cells", kinds, { filters: { RegioS: "*", Soort: "*" }, maxRows: 100_000 }, "500000 cells"],
] as const;

describe.each(REFUSALS)("a refusal on %s without asFile", (_what, of, input, message) => {
  test.each([
    ["a Dutch v4 table: the page and the ZIP", V4, [statline("nl"), ZIP]],
    ["an English table: the page", ENGLISH, [statline("en")]],
    ["a Dutch v3 table: the page", { backend: "v3" }, [statline("nl")]],
    ["a table of another source: nothing", { backend: "derden" }, []],
  ] as const)("%s", async (_name, kind, lines) => {
    const text = await refusal(of(kind), input, false);
    expect(text).toContain(message);
    expect(where(text)).toEqual([...lines]);
  }, LONG);

  test("with links asFile is named in their place", async () => {
    const text = await refusal(of(V4), input, true);
    expect(text).toContain(message);
    expect(text).toMatch(/[.] If the user wants every row as a file, ask it again with asFile: true [(].*[)][.]$/);
    expect(text).not.toContain("StatLine");
    expect(text).not.toContain("datasets.cbs.nl");
  }, LONG);
});

test("with links, a question that is too large for a file too: the page and the ZIP", async () => {
  const text = await refusal(table(V4, 20_000, 51), { maxRows: 100_000 }, true);
  expect(text).toContain("this question reads about 1020000 values");
  expect(text).not.toContain("asFile");
  expect(where(text)).toEqual([statline("nl"), ZIP]);
}, LONG);

describe.each([
  ["a Dutch v4 table", V4, [statline("nl"), ZIP]],
  ["an English table", ENGLISH, [statline("en")]],
] as const)("a refusal of asFile of %s", (_name, kind, lines) => {
  test.each([
    ["before anything is read", 20_000, 51, "this question reads about 1020000 values"],
    ["on the values while reading", 12_000, 45, "this file would hold more than 500000 values"],
  ])("%s", async (_when, regions, measures, message) => {
    const text = await refusal(table(kind, regions, measures), { asFile: true }, true);
    expect(text).toContain(message);
    expect(text).toContain("\nAsk for less, for example");
    expect(where(text)).toEqual([...lines]);
  }, LONG);

  test("on 12 MB", async () => {
    let text = "";
    await onServer({ route: pagedCbs([table(kind, 9_000, 1, 1_400)]) }, ({ call }) =>
      Effect.map(call({ ...EVERY, asFile: true }), (r) => void (text = r.text)),
    );
    expect(text).toContain("the file is larger than 12 MB");
    expect(where(text)).toEqual([...lines]);
  }, LONG);
});
