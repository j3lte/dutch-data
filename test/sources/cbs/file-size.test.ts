/**
 * How much one file holds, on both sides of each limit: the values written, the values read and the bytes. A refusal
 * names what to ask instead, and every suggestion it names gives a file. A server with links and real files.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { FileLimits } from "../../../src/app/http/files.ts";
import { Downloads } from "../../../src/core/downloads.ts";
import { runTool, type ToolOutcome } from "../../../src/core/runner.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/cbs/index.ts";
import type { FakeCode, FakeDim, FakeMeasure, FakeTable } from "../../fixtures/cbs/fake.ts";
import { runTest, world, type Route } from "../../support/effect.ts";
import { onServer } from "../../support/file-server.ts";
import { keepingDownloads } from "../../support/keeping-downloads.ts";
import { pagedCbs } from "../../support/paged-cbs.ts";

const LONG = 60_000;
const FILE_MB = 12 * 1024 * 1024;

type Backend = "v4" | "v3";

interface Shape {
  kinds: number;
  years: number;
  measures: number;
  backend?: Backend;
  /** Characters of the title of a kind. */
  title?: number;
  /** One measure of text of this many characters instead of numbers. */
  text?: number;
  /** Only the first `filled` kinds have values. */
  filled?: number;
  /** Every second kind has no value, also of a text. */
  gaps?: boolean;
}

function codes(n: number, code: (i: number) => string, title: (id: string) => string): FakeCode[] {
  return Array.from({ length: n }, (_, i) => ({ id: code(i), title: title(code(i)) }));
}

function kind(i: number): string {
  return `S${String(i + 1).padStart(5, "0")}`;
}

function table(s: Shape): FakeTable {
  const dims: FakeDim[] = [
    { id: "Soort", kind: "Dimension", codes: codes(s.kinds, kind, (id) => `Soort ${id}`.padEnd(s.title ?? 0, "x")) },
    { id: "Perioden", kind: "TimeDimension", codes: codes(s.years, (i) => `${2000 + i}JJ00`, (id) => `Naam ${id}`) },
  ];
  const measures: FakeMeasure[] = Array.from({ length: s.measures }, (_, i) => ({ id: `M${i}`, title: `Maat ${i}`, ...(s.text ? { type: "String" as const } : {}) }));
  const long = "y".repeat(s.text ?? 0);
  const filled = s.filled ?? s.kinds;
  const empty = (o: Record<string, string>) => s.gaps === true && Number(o.Soort?.slice(1)) % 2 === 0;
  const value = s.text
    ? (o: Record<string, string>) => (empty(o) ? null : long)
    : (o: Record<string, string>) => (Number(o.Soort?.slice(1)) <= filled && !empty(o) ? 1 : null);
  return { id: "T", title: "T", backend: s.backend ?? "v3", dims, measures, value: value as NonNullable<FakeTable["value"]> };
}

const EVERY = { table: "T", filters: { Soort: "*" }, period: "*", asFile: true };

interface Got {
  text: string;
  isError: boolean;
  /** Rows and bytes of the downloaded file; 0 for a refusal. */
  rows: number;
  bytes: number;
  data: number;
}

const DATA = /\/(Observations|TypedDataSet)/;

/** One call on a server with real files, and the download of its link. */
async function ask(t: FakeTable, input: Record<string, unknown> = EVERY, limits?: Partial<FileLimits>): Promise<Got> {
  const got: Got = { text: "", isError: false, rows: 0, bytes: 0, data: 0 };
  const route: Route = pagedCbs([t]);
  await onServer({ route, ...(limits ? { limits } : {}) }, ({ call, download }) =>
    Effect.gen(function* () {
      const r = yield* call(input);
      Object.assign(got, r, { data: world().calls.filter((c) => DATA.test(c.url)).length });
      if (r.isError) {
        expect(r.text).not.toContain("/download/");
        return;
      }
      const file = yield* download(r.text);
      got.rows = file.body.split("\r\n").filter((l) => l.startsWith("S0")).length;
      got.bytes = Buffer.byteLength(file.body);
    }),
  );
  return got;
}

const SUGGESTION = /at most (\d+) of the \d+ (Soort|Perioden|measures)/g;

/** The question that takes one suggestion of a refusal. */
function following(t: FakeTable, what: string, n: number): Record<string, unknown> {
  if (what === "Soort") return { ...EVERY, filters: { Soort: Array.from({ length: n }, (_, i) => kind(i)).join(",") } };
  if (what === "Perioden") return { ...EVERY, period: `laatste:${n}` };
  return { ...EVERY, measures: t.measures.slice(0, n).map((m) => m.id).join(",") };
}

/** Every suggestion the refusal names is asked, and each gives a file; the names of what was suggested. */
async function followAll(t: FakeTable, refusal: string): Promise<string[]> {
  const named = [...refusal.matchAll(SUGGESTION)];
  expect(named.length).toBeGreaterThan(0);
  for (const [, n, what] of named) {
    const got = await ask(t, following(t, what as string, Number(n)));
    expect([what, n, got.isError, got.isError ? got.text : ""]).toEqual([what, n, false, ""]);
    expect(got.rows).toBeGreaterThan(0);
    expect(got.bytes).toBeLessThanOrEqual(FILE_MB);
  }
  return named.map((m) => m[2] as string);
}

// ---------- values ----------

describe.each(["v3", "v4"] as const)("%s: the values of a file", (backend) => {
  test("more than 500000 are refused while written, and the suggestions give a file", async () => {
    // 45 000 rows of 12 measures: 540 000 values
    const t = table({ backend, kinds: 3_000, years: 15, measures: 12 });
    const got = await ask(t);
    expect(got.text).toContain("this file would hold more than 500000 values, the most a file holds");
    expect(got.data).toBeGreaterThan(0);
    expect(await followAll(t, got.text)).toContain("Perioden");
  }, LONG);

  test("more than a file reads are refused before anything is read, and the suggestions give a file", async () => {
    // 45 000 rows of 30 measures: 1 350 000 values
    const t = table({ backend, kinds: 3_000, years: 15, measures: 30 });
    const got = await ask(t);
    expect(got.text).toContain("this question reads about 1350000 values (3000 Soort x 15 Perioden x 30 measures); a file holds at most 500000 values and 12 MB");
    expect(got.data).toBe(0);
    await followAll(t, got.text);
  }, LONG);
});

test("a table that is mostly empty gives a file, though the estimate is 900000 values", async () => {
  const got = await ask(table({ kinds: 3_000, years: 15, measures: 20, filled: 10 }));
  expect([got.isError, got.rows]).toEqual([false, 150]);
}, LONG);

test("a v3 table of many measures is whole, also above the values of one answer", async () => {
  // 6 000 rows of 41 measures: 246 000 values
  const got = await ask(table({ kinds: 600, years: 10, measures: 41 }));
  expect([got.isError, got.rows]).toEqual([false, 6_000]);
}, LONG);

// ---------- bytes ----------

describe.each(["v3", "v4"] as const)("%s: the 12 MB of a file", (backend) => {
  test("long titles under it give a file", async () => {
    const got = await ask(table({ backend, kinds: 3_000, years: 15, measures: 1, title: 200 }));
    expect([got.isError, got.rows]).toEqual([false, 45_000]);
    expect(got.bytes).toBeGreaterThan(9 * 1024 * 1024);
  }, LONG);

  test("long titles over it are refused while written, and the suggestions give a file", async () => {
    const t = table({ backend, kinds: 3_000, years: 15, measures: 1, title: 300 });
    const got = await ask(t);
    expect(got.text).toContain("the file is larger than 12 MB");
    expect(got.data).toBeGreaterThan(0);
    await followAll(t, got.text);
  }, LONG);
});

describe("more about the 12 MB", () => {
  test("over twice that by the estimate is refused before anything is read", async () => {
    const t = table({ kinds: 3_000, years: 15, measures: 1, title: 600 });
    const got = await ask(t);
    expect(got.text).toMatch(/this file would be about \d+ MB \(45000 rows of about \d+ bytes\); a file holds at most 500000 values and 12 MB/);
    expect(got.data).toBe(0);
    await followAll(t, got.text);
  }, LONG);

  test("a text longer than counted is refused while written, and what was measured names what fits", async () => {
    const t = table({ kinds: 3_000, years: 15, measures: 1, text: 300 });
    const got = await ask(t);
    expect(got.text).toContain("the file is larger than 12 MB");
    await followAll(t, got.text);
  }, LONG);

  test("rows that are left out do not count in what was measured", async () => {
    const shape = { kinds: 3_000, years: 15, measures: 1, text: 300 };
    const small = { maxBytes: 1_000_000 };
    const [whole, half] = [await ask(table(shape), EVERY, small), await ask(table({ ...shape, gaps: true }), EVERY, small)];
    expect(whole.text).toContain("the file is larger than");
    expect(half.text).toBe(whole.text);
  }, LONG);

  test("a refused file leaves no link and no open file", async () => {
    // `onServer` checks that every file is closed and none is left
    const got = await ask(table({ kinds: 100, years: 2, measures: 1 }), EVERY, { maxBytes: 1_000 });
    expect(got.isError).toBe(true);
    expect(got.text).toContain("the file is larger than");
    expect(got.text).toContain("Ask for less");
  });
});

// ---------- the sentence about the file ----------

const QUERY = source.tools.find((t) => t.name === "cbs_query") as ToolDef;
const ASK = "If the user wants every row as a file, ask it again with asFile: true (a file holds at most 500000 values).";

/** The same question without `asFile`, on a server with links. */
function plain(t: FakeTable, more: Record<string, unknown> = {}): Promise<ToolOutcome> {
  const call = runTool(QUERY, { table: "T", filters: { Soort: "*" }, period: "*", ...more }, { decode: true, deadline: false, format: "json" });
  return runTest(Effect.provideService(call, Downloads, keepingDownloads([])), { route: pagedCbs([t]) });
}

describe("a refusal names asFile where a file would be made", () => {
  test("on the values of one answer, when a file may read them", async () => {
    const got = await plain(table({ kinds: 3_000, years: 15, measures: 6 }));
    expect(got.text).toContain("this question reads about 270000 values");
    expect(got.text).toEndWith(ASK);
  });

  test("not when a file would be refused too: by the values it reads", async () => {
    const got = await plain(table({ kinds: 3_000, years: 15, measures: 30 }));
    expect(got.text).toContain("this question reads about 1350000 values");
    expect(got.text).not.toContain("asFile");
    expect(got.text).toContain("on StatLine they can select");
  });

  test("nor by its bytes: the refusal on rows then names the StatLine page", async () => {
    const got = await plain(table({ kinds: 3_000, years: 15, measures: 1, title: 600 }));
    expect(got.text).toContain("rows");
    expect(got.text).not.toContain("asFile");
    expect(got.text).toContain("on StatLine they can select");
  });
});
