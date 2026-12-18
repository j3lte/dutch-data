import { describe, expect, test } from "bun:test";
import { groups, type Measured } from "../../../src/sources/ndw/totals.ts";

function row(weg: string, soort: Measured["soort"], fileKm: number | null = null, vertragingMin: number | null = null): Measured {
  return { soort, weg, van: null, tot: null, fileKm, vertragingMin };
}

describe("groups order", () => {
  test("queue km, then jams, then delay, then situations; onbekend last", () => {
    const rows = [row("ZH", "werk"), row("ZH", "werk"), row("ZH", "werk"), row("NH", "file"), row("D", "file", null, 5), row("O", "file", 1), row("onbekend", "file", 9)];
    expect(groups(rows, (r) => r.weg ?? "onbekend").map((g) => g.groep)).toEqual(["O", "D", "NH", "ZH", "onbekend"]);
  });
});
