/** A refusal on rows or cells of a table with a StatLine page says that the whole table can be downloaded there. */
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { Downloads } from "../../../src/core/downloads.ts";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/cbs/index.ts";
import { fakeCbs, type FakeTable } from "../../fixtures/cbs/fake.ts";
import { runTest } from "../../support/effect.ts";

const SENTENCE = "If the user wants the whole table as a file, they can select and download it on StatLine:";

function table(backend: "v4" | "derden"): FakeTable {
  const codes = Array.from({ length: 3 }, (_, i) => ({ id: `GM000${i + 1}`, title: `GM000${i + 1}` }));
  return { id: "T", title: "T", backend, dims: [{ id: "RegioS", kind: "GeoDimension", codes }], measures: [{ id: "M0", title: "Aantal" }] };
}

async function refusal(t: FakeTable, links: boolean): Promise<string> {
  const tool = source.tools.find((x) => x.name === "cbs_query") as ToolDef;
  const call = runTool(tool, { table: "T", filters: { RegioS: "*" }, maxRows: 2 }, { decode: true, deadline: false, format: "json" });
  const withLinks = Downloads.of({ mode: "link", offer: () => Effect.die(new Error("no")), offerFile: () => Effect.die(new Error("no")) });
  const outcome = await runTest(links ? Effect.provideService(call, Downloads, withLinks) : call, { route: fakeCbs([t]) });
  expect(outcome.isError).toBe(true);
  expect(outcome.text).toContain("more than maxRows 2");
  return outcome.text;
}

test("without links the StatLine page is named", async () => {
  expect(await refusal(table("v4"), false)).toContain(`${SENTENCE} https://opendata.cbs.nl/statline/#/CBS/nl/dataset/T/table`);
});

test("a table without a StatLine page gets no sentence", async () => {
  expect(await refusal(table("derden"), false)).not.toContain(SENTENCE);
});

test("with links asFile is named in its place", async () => {
  const text = await refusal(table("v4"), true);
  expect(text).toContain("asFile: true");
  expect(text).not.toContain(SENTENCE);
});
