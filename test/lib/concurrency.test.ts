/** Bounded-concurrency map (src/lib/concurrency.ts). */
import { describe, expect, test } from "bun:test";
import { pool } from "../../src/lib/concurrency.ts";

describe("pool", () => {
  test("results in input order, never more than `limit` in flight", async () => {
    let active = 0;
    let peak = 0;
    const out = await pool(
      [5, 1, 4, 2, 3, 0],
      async (x) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, x));
        active--;
        return x * 10;
      },
      2,
    );
    expect(out).toEqual([50, 10, 40, 20, 30, 0]);
    expect(peak).toBe(2);
  });
  test("empty input; a rejection propagates", async () => {
    expect(await pool([], async (x: number) => x)).toEqual([]);
    await expect(pool([1, 2], async (x) => (x === 2 ? Promise.reject(new Error("boom")) : x))).rejects.toThrow("boom");
  });
});
