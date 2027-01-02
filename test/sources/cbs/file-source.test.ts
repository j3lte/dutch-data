/**
 * `asFile` against a CBS that does not behave: a page that is not a page, a next link that goes round, and a table that
 * is published anew while it is read. A file is the whole of one version of the table, or there is no file.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Downloads } from "../../../src/core/downloads.ts";
import { runTool, type ToolOutcome } from "../../../src/core/runner.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/cbs/index.ts";
import type { FakeCode, FakeDim, FakeTable } from "../../fixtures/cbs/fake.ts";
import { json, runTest, world, type Route } from "../../support/effect.ts";
import { keepingDownloads } from "../../support/keeping-downloads.ts";
import { pagedCbs } from "../../support/paged-cbs.ts";

const QUERY = source.tools.find((t) => t.name === "cbs_query") as ToolDef;
const DATA = /\/(Observations|TypedDataSet)$/;
const DATE_LIST = /\/(CBS\/Datasets|ODataCatalog\/Tables)$/;

type Backend = "v4" | "v3";
type Rows = Record<string, unknown>[];

function codes(n: number, code: (i: number) => string): FakeCode[] {
  return Array.from({ length: n }, (_, i) => ({ id: code(i), title: `Naam ${code(i)}` }));
}

function table(backend: Backend, regions = 6, capAt = 4): FakeTable {
  const dims: FakeDim[] = [{ id: "RegioS", kind: "GeoDimension", codes: codes(regions, (i) => `GM${String(i + 1).padStart(4, "0")}`) }];
  return { id: "T", title: "T", backend, dims, measures: [{ id: "M0", title: "Aantal" }], value: () => 1, ...(backend === "v3" ? { capAt } : {}) };
}

interface Asked {
  outcome: ToolOutcome;
  files: string[];
  data: number;
  dates: number;
}

function dateAsked(url: URL): boolean {
  return DATE_LIST.test(url.pathname) && (url.searchParams.get("$filter") ?? "").startsWith("Identifier eq ");
}

async function ask(route: Route, filters: Record<string, string> = { RegioS: "*" }): Promise<Asked> {
  const files: string[] = [];
  const call = runTool(QUERY, { table: "T", filters, asFile: true }, { decode: true, deadline: false, format: "json" });
  const outcome = await runTest(Effect.provideService(call, Downloads, keepingDownloads(files)), { route });
  const urls = world().calls.map((c) => new URL(c.url));
  return { outcome, files, data: urls.filter((u) => DATA.test(u.pathname)).length, dates: urls.filter(dateAsked).length };
}

function noFile(a: Asked): string {
  expect(a.outcome.isError).toBe(true);
  expect(a.outcome.text).not.toContain("/download/");
  expect(a.files).toEqual([]);
  return a.outcome.text;
}

// ---------- a page that is not a page ----------

/** The rows of the page CBS would give and the address of the next one, changed into what comes back instead. */
type Answer = (rows: Rows, url: URL) => { rows?: Rows; next?: string; body?: Record<string, unknown> };

/** A CBS of two pages of which the data requests are answered by `answer`. */
function broken(backend: Backend, answer: Answer): Route {
  const paged = pagedCbs([table(backend)], { pageSize: 4 });
  const link = backend === "v4" ? "@odata.nextLink" : "odata.nextLink";
  return async (url, call) => {
    if (!DATA.test(url.pathname)) return paged(url, call);
    const real = (await ((await paged(url, call)) as Response).json()) as Record<string, unknown>;
    const got = answer(real.value as Rows, url);
    return json(got.body ?? { value: got.rows ?? real.value, ...(got.next ? { [link]: got.next } : real[link] ? { [link]: real[link] } : {}) });
  };
}

function second(url: URL): boolean {
  return url.searchParams.has("$skip");
}

function skipped(url: URL, skip: number | undefined): string {
  const next = new URL(url);
  if (skip === undefined) next.searchParams.delete("$skip");
  else next.searchParams.set("$skip", String(skip));
  return next.toString();
}

describe.each(["v4", "v3"] as const)("%s: a page that is not a page", (backend) => {
  const error = backend === "v4" ? { error: { code: "500", message: "timeout" } } : { "odata.error": { code: "", message: { value: "timeout" } } };
  const NO_ROWS = "T: CBS answered without the rows of the table, so the file was not made";

  test.each<[string, Answer]>([
    ["an empty object", (_rows, url) => (second(url) ? { body: {} } : {})],
    ["an error", (_rows, url) => (second(url) ? { body: error } : {})],
    ["rows and an error", (rows, url) => (second(url) ? { body: { value: rows, ...error } } : {})],
  ])("page 2 is %s", async (_name, answer) => {
    const a = await ask(broken(backend, answer));
    expect(noFile(a)).toContain(NO_ROWS);
    expect(a.data).toBe(2);
  });

  test.each<[string, Answer]>([
    ["to itself", (_rows, url) => (second(url) ? { next: url.toString() } : {})],
    ["back to the first page, with empty pages", (_rows, url) => ({ rows: [], next: skipped(url, second(url) ? undefined : 4) })],
  ])("a next link %s", async (_name, answer) => {
    const a = await ask(broken(backend, answer));
    expect(noFile(a)).toContain("CBS gave the address of a page that was already read");
    expect(a.data).toBeLessThanOrEqual(3);
  });
});

// ---------- a table that changes while it is read ----------

/** The catalog says `stamps[i]` the i-th time the date of one table is asked; the last one stays. */
function published(meta: Route, backend: Backend, stamps: string[]): Route {
  let asked = 0;
  return (url, call) => {
    if (!dateAsked(url)) return meta(url, call);
    const stamp = stamps[Math.min(asked++, stamps.length - 1)];
    const time = backend === "v4" ? "T00:00:00+02:00" : "T02:00:00";
    return json({ value: [{ Identifier: "T", Modified: `${stamp}${time}` }] });
  };
}

const CHANGED = "T: CBS published a new version of the table while it was read, so the file was not made";
describe.each(["v4", "v3"] as const)("%s: a table that CBS changes", (backend) => {
  const paged = (pageSize: number) => pagedCbs([table(backend, 6, pageSize)], { pageSize });

  test("between two pages", async () => {
    const a = await ask(published(paged(4), backend, ["2026-06-23", "2026-06-24"]));
    expect(noFile(a)).toContain(CHANGED);
    expect([a.data, a.dates]).toEqual([2, 2]);
  });

  test("a one-page table asks the date once", async () => {
    const a = await ask(published(paged(10), backend, ["2026-06-23", "2026-06-24"]));
    expect(a.outcome.isError).toBe(false);
    expect([a.data, a.dates]).toEqual([1, 1]);
  });

  test("the date in the file and in the answer is the one asked now", async () => {
    // the catalog in the cache still says 2026-06-01
    const a = await ask(published(paged(4), backend, ["2026-06-23"]));
    expect(a.files[0]).toContain('Door CBS gewijzigd op;"=""2026-06-23"""\r\n');
    expect(JSON.parse(a.outcome.text)).toMatchObject({ gewijzigd: "2026-06-23" });
    expect([a.data, a.dates]).toEqual([2, 2]);
  });

  test("a table that the catalog does not list", async () => {
    const meta = paged(4);
    const a = await ask((url, call) => (dateAsked(url) ? json({ value: [] }) : meta(url, call)));
    expect(a.outcome.isError).toBe(false);
    expect(a.files[0]).toContain('Door CBS gewijzigd op;"=""2026-06-01"""\r\n');
  });
});
