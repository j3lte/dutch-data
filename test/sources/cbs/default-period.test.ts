/** The default period is the last whole year; newer months are said (review 2026-12-22). */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { fakeCbs, type FakeTable } from "../../fixtures/cbs/fake.ts";
import { runTest } from "../../support/effect.ts";
import { buildQuery, run } from "../../../src/sources/cbs/query.ts";
import { newerThanLatest } from "../../../src/sources/cbs/select.ts";
import type { Code } from "../../../src/sources/cbs/types.ts";

const codes = (s: string): Code[] => s.split(" ").map((id) => ({ id, title: id }));

describe("newerThanLatest", () => {
  test.each([
    ["months after the last year", "2025MM12 2025JJ00 2026MM10 2026MM11", "newer: 2026-11 (laatste:1m)"],
    ["quarters", "2025JJ00 2026KW01 2026KW02", "newer: 2026Q2 (laatste:1k)"],
    ["months of the last year only", "2025MM12 2025JJ00", undefined],
    ["no years: the default is the newest code", "2026MM10 2026MM11", undefined],
    ["years only", "2025JJ00 2026JJ00", undefined],
  ])("%s", (_n, list, note) => {
    expect(newerThanLatest(codes(list))).toBe(note as string);
  });
});

const TABLE: FakeTable = {
  id: "82015NED",
  title: "Uitkeringen",
  backend: "v4",
  dims: [{ id: "Perioden", kind: "TimeDimension", codes: [{ id: "2025JJ00", title: "2025" }, { id: "2026MM11", title: "2026 november" }] }],
  measures: [{ id: "M1", title: "Uitkeringen" }],
  value: () => 1,
};

describe("the note on a query", () => {
  const let_ = (dims: Record<string, string>) => runTest(Effect.flatMap(buildQuery(TABLE.id, dims), (q) => run(q)), { route: fakeCbs([TABLE]) }).then((r) => r.let ?? "");

  test("an unset or plain `laatste` period says what is newer", async () => {
    expect(await let_({})).toContain("newer: 2026-11 (laatste:1m)");
    expect(await let_({ Perioden: "laatste" })).toContain("newer: 2026-11");
    expect(await let_({ Perioden: "laatste:1" })).toContain("newer: 2026-11");
  });
  test("a period the caller chose says nothing", async () => {
    expect(await let_({ Perioden: "2025" })).not.toContain("newer");
  });
});
