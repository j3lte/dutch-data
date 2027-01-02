/**
 * `cbs_query` with `asFile`: every row of a selection as a CSV behind a link on a server with links, and nothing written
 * anywhere else. Every refusal comes before the data is asked.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Downloads } from "../../../src/core/downloads.ts";
import { runTool, type ToolOutcome } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/cbs/index.ts";
import { BOM } from "../../../src/lib/csv-write.ts";
import type { FakeCode, FakeDim, FakeTable } from "../../fixtures/cbs/fake.ts";
import { TABLES as WITHIN_TABLES } from "../../fixtures/cbs/within-years.ts";
import { json, runTest, world, type Route, type TestOptions, type TestServices } from "../../support/effect.ts";
import { testFolder, type TestFolder } from "../../support/held-files.ts";
import { app, INIT, messages, post, session } from "../../support/http-app.ts";
import { keepingDownloads } from "../../support/keeping-downloads.ts";
import { latch, until } from "../../support/latch.ts";
import { pagedCbs } from "../../support/paged-cbs.ts";

const QUERY = source.tools.find((t) => t.name === "cbs_query") as ToolDef;
const ASK = "If the user wants every row as a file, ask it again with asFile: true (a file holds at most 100000 values).";
const LONG = 30_000;

function codes(n: number, code: (i: number) => string): FakeCode[] {
  return Array.from({ length: n }, (_, i) => ({ id: code(i), title: `Naam ${code(i)}` }));
}

function table(id: string, regions: number, years: number, more: Partial<FakeTable> = {}): FakeTable {
  const dims: FakeDim[] = [
    { id: "RegioS", title: "Regio's", kind: "GeoDimension", codes: codes(regions, (i) => `GM${String(i + 1).padStart(4, "0")}`) },
    { id: "Perioden", kind: "TimeDimension", codes: codes(years, (i) => `${2015 + i}JJ00`) },
  ];
  return { id, title: `Tabel ${id}`, backend: "v4", dims, measures: [{ id: "M0", title: "Aantal" }], ...more };
}

const SMALL = table("SMALL", 4, 3);
const ALL = { table: "SMALL", filters: { RegioS: "*", Perioden: "*" }, asFile: true };

function ask(input: Record<string, unknown>): Effect.Effect<ToolOutcome, never, ToolServices> {
  return runTool(QUERY, input, { decode: true, deadline: false, format: "json" });
}

interface Answer {
  rijen: Record<string, unknown>[];
  rijenTotaal: number;
  bestand: Record<string, unknown>;
  kolommen: Record<string, unknown>;
  let?: string;
}

interface Asked {
  outcome: ToolOutcome;
  files: string[];
  /** The URLs asked of CBS. */
  calls: string[];
}

/** One `cbs_query` on a server with links (or, with `links: false`, on stdio). */
async function query(input: Record<string, unknown>, tables: FakeTable[] = [SMALL], o: TestOptions & { links?: boolean } = {}): Promise<Asked> {
  const files: string[] = [];
  const call = o.links === false ? ask(input) : Effect.provideService(ask(input), Downloads, keepingDownloads(files));
  const outcome = await runTest(call, { route: pagedCbs(tables, { sparse: true }), ...o });
  return { outcome, files, calls: world().calls.map((c) => c.url) };
}

function answer(a: Asked): Answer {
  expect(a.outcome.text).not.toBe("Internal error while running the tool.");
  expect(a.outcome.isError).toBe(false);
  return JSON.parse(a.outcome.text) as Answer;
}

function dataCalls(calls: readonly string[]): string[] {
  return calls.filter((u) => /\/(Observations|TypedDataSet)/.test(u));
}

function refused(a: Asked): string {
  expect(a.outcome.isError).toBe(true);
  expect(a.files).toEqual([]);
  expect(dataCalls(a.calls)).toEqual([]);
  return a.outcome.text;
}

describe("the answer", () => {
  test("the first 5 rows, the number of rows and the link; the file holds them all", async () => {
    const a = await query(ALL);
    const r = answer(a);
    expect(r.rijen).toHaveLength(5);
    expect(r.rijenTotaal).toBe(12);
    // no trend columns: they are our own calculation
    expect(Object.keys(r.kolommen)).toEqual(["aantal"]);
    expect(Object.keys(r.rijen[0] ?? {})).toEqual(["RegioS", "RegioS_titel", "Perioden", "Perioden_titel", "aantal"]);
    expect(r.bestand).toMatchObject({ url: "https://mcp.example.org/download/1", licentie: "Bron: CBS, CC BY 4.0", bytes: Buffer.byteLength(a.files[0] ?? "") });
    const lines = (a.files[0] ?? "").split("\r\n");
    expect(lines[0]).toBe(`${BOM}Regio's (code);Regio's;Perioden (code);Perioden;Aantal (aantal)`);
    expect(lines.slice(1, 13).every((l) => /^GM000\d;Naam GM000\d;201\dJJ00;Naam 201\dJJ00;1$/.test(l))).toBe(true);
    expect(lines[13]).toBe("");
    expect(lines[15]).toBe("Tabel;SMALL: Tabel SMALL");
    expect(lines).toContain("StatLine;https://opendata.cbs.nl/statline/#/CBS/nl/dataset/SMALL/table");
  });

  test("the file of a fixed dimension names it below the table", async () => {
    const a = await query({ ...ALL, filters: { RegioS: "*", Perioden: "2016" } });
    expect(a.files[0]).toContain("Vast: Perioden;Naam 2016JJ00 (2016JJ00)\r\n");
  });

  test("with measures, only those columns, with their own values", async () => {
    const two = table("TWO", 2, 1, { measures: [{ id: "M0", title: "Een" }, { id: "M1", title: "Twee" }], value: (o) => (o.Measure === "M1" ? 2 : 1) });
    const a = await query({ table: "TWO", filters: { RegioS: "*" }, measures: "M1", asFile: true }, [two]);
    expect(Object.keys(answer(a).kolommen)).toEqual(["twee"]);
    const lines = (a.files[0] ?? "").split("\r\n");
    expect(lines.slice(0, 3)).toEqual([`${BOM}Regio's (code);Regio's;Twee (aantal)`, "GM0001;Naam GM0001;2", "GM0002;Naam GM0002;2"]);
  });

  test("maxRows does not count for a file", async () => {
    expect(answer(await query({ ...ALL, maxRows: 1 })).rijenTotaal).toBe(12);
  });

  test("a note on the gemeenten goes into the answer once and into the file", async () => {
    const a = await query({ table: "85999NED", within: "VR09", level: "gemeente", period: "2019..2025", asFile: true }, WITHIN_TABLES);
    const note = "within VR09: the gemeenten of 2019 to 2025 combined";
    expect(answer(a).let).toBe(note);
    expect(a.files[0]).toContain(`Let op;${note}\r\n`);
  });

  test("two calls, two links: nothing of it is cached", async () => {
    const files: string[] = [];
    const twice = Effect.provideService(Effect.all([ask(ALL), ask(ALL)]), Downloads, keepingDownloads(files));
    const [a, b] = await runTest(twice, { route: pagedCbs([SMALL]) });
    expect(a.text).toContain("download/1");
    expect(b.text).toContain("download/2");
    expect(dataCalls(world().calls.map((c) => c.url))).toHaveLength(2);
  });
});

describe("refusals before any request", () => {
  test.each([
    ["countOnly", { countOnly: true }],
    ["top", { top: 3 }],
    ["compareTo", { compareTo: "2015" }],
    ["perInhabitant", { perInhabitant: true }],
    ["aggregateTo", { aggregateTo: "provincie" }],
  ])("asFile with %s", async (name, more) => {
    const a = await query({ ...ALL, ...more });
    expect(refused(a)).toContain(`asFile gives every row of the selection, so it cannot be combined with ${name}`);
    expect(a.calls).toEqual([]);
  });

  test("stdio and the CLI", async () => {
    const a = await query(ALL, [SMALL], { links: false });
    expect(refused(a)).toBe("asFile works only on a hosted server with download links\nRun the same query in the CLI and send its output to a file (see the README), or leave asFile out and ask for less.");
    expect(a.calls).toEqual([]);
  });

  test("serve without PUBLIC_URL", async () => {
    const off = Downloads.of({ mode: "off", offer: () => Effect.die(new Error("no")), offerFile: () => Effect.die(new Error("no file here")) });
    const outcome = await runTest(Effect.provideService(ask(ALL), Downloads, off), { route: pagedCbs([SMALL]) });
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain("asFile does not work on this server: its owner has not turned on download links");
    expect(world().calls).toEqual([]);
  });
});

describe("refusals before any data request", () => {
  test.each([
    ["of another body, on the host of other bodies", { backend: "derden" }],
    ["that the catalog gives CBS, on the host of other bodies", { backend: "derden", catalog: "CBS" }],
    ["of another body, on the host of CBS", { backend: "v3", catalog: "Politie" }],
  ] as const)("a table %s", async (_name, more) => {
    const a = await query({ ...ALL, table: "OTHER" }, [table("OTHER", 2, 2, more)]);
    expect(refused(a)).toContain("asFile is only for tables of CBS itself");
  });

  test.each([
    ["a Dutch v4 table has CBS's zip", "v4", true],
    ["a v3 table has none", "v3", false],
  ] as const)("a question that reads far more than a file holds: %s", async (_name, backend, zip) => {
    const a = await query({ ...ALL, table: "HUGE" }, [table("HUGE", 20_000, 11, { backend })]);
    const text = refused(a);
    expect(text).toContain("this question reads about 220000 values");
    expect(text).toContain("A file holds at most 100000 values.");
    expect(text.includes("https://datasets.cbs.nl/CSV/CBS/nl/HUGE (it can be hundreds of megabytes)")).toBe(zip);
  });

  test("an estimate above what a file holds passes when fewer values are there", async () => {
    // 132 000 by the code lists, 2 000 in the table
    const t = table("GAPS", 12_000, 11, { value: (o) => (Number(o.RegioS?.slice(2)) <= 2_000 && o.Perioden === "2015JJ00" ? 1 : null) });
    expect(answer(await query({ ...ALL, table: "GAPS" }, [t])).rijenTotaal).toBe(2_000);
  }, LONG);
});

// ---------- the advice of a refusal ----------

/** 400 gemeenten and 31 years: a few measures more or less decide what is read at all and what fits a file. */
function core(measures: number): FakeTable {
  return table("CORE", 400, 31, { measures: Array.from({ length: measures }, (_, i) => ({ id: `M${i}`, title: `Maat ${i}` })), value: () => 1 });
}

const PERIODS = /at most (\d+) of the 31 Perioden/;

describe("the advice of a refusal fits a file", () => {
  test.each([
    ["on the estimate", 20, "this question reads about 248000 values"],
    ["on the values that are there", 10, "this file would hold more than 100000 values"],
  ])("%s", async (_name, measures, refusal) => {
    const input = { table: "CORE", filters: { RegioS: "*" }, period: "*", asFile: true };
    const first = await query(input, [core(measures)]);
    expect(first.outcome.isError).toBe(true);
    expect(first.files).toEqual([]);
    expect(first.outcome.text).toContain(refusal);
    const named = Number(PERIODS.exec(first.outcome.text)?.[1]);
    expect(named).toBe(Math.floor(100_000 / (400 * measures)));
    const second = await query({ ...input, period: `laatste:${named}` }, [core(measures)]);
    expect(answer(second).rijenTotaal).toBe(400 * named);
  }, LONG);
});

// ---------- the refusals of the plain query ----------

const MANY = table("MANY", 500, 11);

function cells(): FakeTable {
  const dims: FakeDim[] = ["A", "B", "C", "D"].map((id, i) => ({ id, kind: "Dimension", codes: codes(i === 3 ? 45 : 10, (n) => `${id}${n}`) }));
  return { id: "CELLS", title: "CELLS", backend: "v4", dims, measures: [{ id: "M0", title: "Aantal" }] };
}

describe("the refusals on rows and on cells name asFile", () => {
  const rows = { table: "MANY", filters: { RegioS: "*", Perioden: "*" } };
  const wide = { table: "CELLS", filters: { A: "*", B: "*", C: "*", D: "*" }, maxRows: 100_000 };

  test.each([
    ["rows", rows, MANY],
    ["cells", wide, cells()],
  ])("%s, on a server with links", async (_name, input, t) => {
    expect(refused(await query(input, [t]))).toContain(ASK);
  });

  test.each([
    ["without links", rows, MANY, false],
    ["with top, which asFile does not take", { ...rows, top: 5_000 }, table("MANY", 500, 11, { backend: "v3" }), true],
    ["for a table of another body", rows, table("MANY", 500, 11, { backend: "derden" }), true],
  ])("not %s", async (_name, input, t, links) => {
    const text = refused(await query(input, [t], { links }));
    expect(text).toContain("rows");
    expect(text).not.toContain("asFile");
  });

  test("not in other tools", async () => {
    const t = source.tools.find((x) => x.name === "cbs_migration") as ToolDef;
    const decoded = Schema.decodeUnknownEffect(t.parameters)({ level: "gemeente", period: "*", maxRows: 1 }) as Effect.Effect<never, Schema.SchemaError>;
    const call = runTool(t, Effect.runSync(decoded), { decode: false, deadline: false, format: "json" });
    const outcome = await runTest(Effect.provideService(call, Downloads, keepingDownloads([])), { route: pagedCbs([table("37259ned", 500, 11)]) });
    expect(outcome.isError).toBe(true);
    expect(outcome.text).not.toContain("asFile");
  });
});

// ---------- on the server, with real files ----------

const ENV = { PUBLIC_URL: "https://mcp.example.org/dutch-data", RATE_LIMIT_PER_MIN: "0" };

async function onServer(o: TestOptions & { route: Route }, body: (server: Server, folder: TestFolder) => Effect.Effect<void, never, TestServices>): Promise<void> {
  const folder = testFolder();
  try {
    await runTest(
      Effect.flatMap(serverWith(folder), (server) => body(server, folder)),
      { ...o, env: ENV },
    );
    expect(folder.allClosed()).toBe(true);
    expect(folder.left()).toEqual([]);
  } finally {
    folder.remove();
  }
}

function serverWith(folder: TestFolder) {
  return Effect.gen(function* () {
    const { send } = yield* app([source], [], "info", { dir: folder.dir, fs: folder.fs });
    const headers = yield* session(send, INIT.params.protocolVersion);
    let id = 10;
    const call = (args: Record<string, unknown>) =>
      Effect.gen(function* () {
        const body = { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "cbs_query", arguments: args } };
        const result = (yield* messages(yield* send(post(body, headers))))[0]?.result;
        return { text: (result?.content as Array<{ text: string }>)[0]?.text ?? "", isError: result?.isError === true };
      });
    const download = (text: string) =>
      Effect.gen(function* () {
        const path = /https:\/\/mcp\.example\.org\/dutch-data(\/download\/[A-Za-z0-9_-]{43})/.exec(text)?.[1];
        const res = yield* send(new Request(`http://localhost${path}`));
        return { headers: res.headers, body: new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* Effect.promise(() => res.arrayBuffer())) };
      });
    return { call, download };
  });
}

type Server = Effect.Success<ReturnType<typeof serverWith>>;

describe("on a server with links", () => {
  test("the link gives the CSV of the whole table", () =>
    onServer({ route: pagedCbs([SMALL], { pageSize: 5 }) }, ({ call, download }) =>
      Effect.gen(function* () {
        const r = yield* call(ALL);
        expect(r.isError).toBe(false);
        const file = yield* download(r.text);
        expect(file.headers.get("content-disposition")).toMatch(/filename="cbs-SMALL-\d{4}-\d{2}-\d{2}\.csv"/);
        expect(file.body.startsWith(`${BOM}Regio's (code);`)).toBe(true);
        expect(file.body.split("\r\n").filter((l) => l.startsWith("GM"))).toHaveLength(12);
      }),
    ));

  test("a page that fails half-way leaves no file and no link", () => {
    const paged = pagedCbs([SMALL], { pageSize: 5 });
    const route: Route = (url, c) => (url.searchParams.has("$skip") ? json({ error: { message: "no" } }, 400) : paged(url, c));
    return onServer({ route }, ({ call }, folder) =>
      Effect.gen(function* () {
        const r = yield* call(ALL);
        expect(r.isError).toBe(true);
        expect(r.text).not.toContain("/download/");
        expect(folder.log.opens).toBe(1);
        expect(folder.log.closes).toBe(1);
      }),
    );
  });

  test("an export that runs out of time gives back its turn and its place", () => {
    const big = table("BIG", 25_000, 1, { value: () => 1 });
    const paged = pagedCbs([big]);
    let hang = true;
    let hung = 0;
    const route: Route = (url, c) => {
      if (!hang || !url.pathname.endsWith("/Observations")) return paged(url, c);
      hung++;
      return new Promise<Response>(() => {});
    };
    return onServer({ route, clock: "test" }, ({ call }) =>
      Effect.gen(function* () {
        const input = { table: "BIG", filters: { RegioS: "*" }, asFile: true };
        const first = yield* Effect.forkChild(call(input));
        yield* until(() => hung === 1, "the export reads", 2_000);
        yield* TestClock.adjust("200 seconds");
        expect((yield* Fiber.join(first)).isError).toBe(true);
        hang = false;
        // the next file gets its turn, and it reads without waiting
        expect((yield* call(input)).text).toContain("/download/");
      }),
    );
  }, LONG);

  test("an export and two large questions at the same time all finish", () => {
    const big = table("BIG", 25_000, 1);
    const paged = pagedCbs([big]);
    const empty: Route = (url, c) => (url.pathname.endsWith("/Observations") ? json({ value: [] }) : paged(url, c));
    const gate = latch(empty, (u) => u.pathname.endsWith("/Observations"));
    return onServer({ route: gate.route }, ({ call }) =>
      Effect.gen(function* () {
        const input = { table: "BIG", filters: { RegioS: "*" }, maxRows: 100_000 };
        const all = yield* Effect.forkChild(
          Effect.all([call({ ...input, asFile: true }), call(input), call({ ...input, filters: { RegioS: "GM*" } })], { concurrency: 3 }),
        );
        // two places: the third waits for one of them
        yield* until(() => gate.started() === 2, "two large reads", 2_000);
        gate.open();
        for (const r of yield* Fiber.join(all)) expect(r.isError).toBe(false);
        expect(gate.started()).toBe(3);
      }),
    );
  }, LONG);
});
