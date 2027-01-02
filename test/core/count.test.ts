import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { countIn, holding, holds, rowsIn } from "../../src/core/http/count.ts";

const URL_X = "https://api.example.org/x?q=1";
const NEED = { rows: "items", count: "total" } as const;

interface Answer {
  items?: unknown;
  total?: unknown;
}

const REFUSED = { _tag: "UpstreamError", source: "s", status: 200, reason: "refused", url: URL_X };

describe("what an answer must hold", () => {
  test.each<[string, Answer | null | undefined, string]>([
    ["no answer", undefined, "no count"],
    ["null", null, "no count"],
    ["neither", {}, "no count"],
    ["rows without a count", { items: [] }, "no count"],
    ["a count that is a text", { items: [], total: "3" }, "no count"],
    ["a count that is no number", { items: [], total: Number.NaN }, "no count"],
    ["a count without rows", { total: 0 }, "no rows"],
    ["rows that are null", { items: null, total: 0 }, "no rows"],
    ["rows that are an object", { items: {}, total: 0 }, "no rows"],
  ])("%s is refused, and no cache may keep it", (_name, answer, what) => {
    const e = Effect.runSync(Effect.flip(holding(answer, NEED, URL_X, "s")));
    expect(e).toMatchObject({ ...REFUSED, message: `${what} in the answer from api.example.org` });
    expect(holds(answer, NEED)).toBe(false);
  });

  test.each<[string, Answer]>([
    ["nothing found", { items: [], total: 0 }],
    ["rows", { items: [1], total: 1 }],
  ])("%s is the answer itself", (_name, answer) => {
    expect(Effect.runSync(holding(answer, NEED, URL_X, "s"))).toBe(answer as never);
    expect(holds(answer, NEED)).toBe(true);
  });

  test("only what is asked must be there", () => {
    expect(holds({ items: [] }, { rows: "items" })).toBe(true);
    expect(holds({ total: 0 }, { count: "total" })).toBe(true);
    expect(Effect.runSync(holding({ items: [] }, { rows: "items" }, URL_X, "s"))).toEqual({ items: [] });
  });
});

test.each([[undefined], [null], ["0"], [Number.NaN], [Number.POSITIVE_INFINITY]])("countIn: %p is no count", (found) => {
  expect(Effect.runSync(Effect.flip(countIn(found, URL_X, "s")))).toMatchObject(REFUSED);
});

test("a 0 and an empty list are what the server says", () => {
  expect(Effect.runSync(countIn(0, URL_X, "s"))).toBe(0);
  expect(Effect.runSync(rowsIn([], URL_X, "s"))).toEqual([]);
});
