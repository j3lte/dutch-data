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

function codes(n: number): FakeCode[] {
  return Array.from({ length: n }, (_, i) => ({ id: `GM${String(i + 1).padStart(4, "0")}`, title: "Plaats" }));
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

describe("a refusal on rows without asFile", () => {
  test.each([
    ["a Dutch v4 table: the page and the ZIP", V4, [statline("nl"), ZIP]],
    ["an English table: the page", ENGLISH, [statline("en")]],
    ["a Dutch v3 table: the page", { backend: "v3" }, [statline("nl")]],
    ["a table of another source: nothing", { backend: "derden" }, []],
  ] as const)("%s", async (_name, kind, lines) => {
    const text = await refusal(table(kind, 3, 1), { maxRows: 2 }, false);
    expect(text).toContain("more than maxRows 2");
    expect(where(text)).toEqual([...lines]);
  });

  test("with links asFile is named in their place", async () => {
    const text = await refusal(table(V4, 3, 1), { maxRows: 2 }, true);
    expect(text).toContain("asFile: true");
    expect(text).not.toContain("StatLine");
    expect(text).not.toContain("datasets.cbs.nl");
  });
});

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
