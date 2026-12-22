import { describe, expect, test } from "bun:test";
import { parseExams } from "../../../src/sources/duo/exams.ts";
import { world } from "../../support/effect.ts";
import { call, EXAMS, fails, type Obj } from "./helpers.ts";

const rows = (r: Obj): Obj[] => r.rows as Obj[];

describe("exam file", () => {
  test("parses school years, sexes and hidden cells", () => {
    const d = parseExams(EXAMS);
    expect(d?.years).toEqual([2020, 2021, 2022, 2023, 2024]);
    expect(d?.rows[0]).toMatchObject({ brin: "00AH00", type: "HAVO", profiel: "HAVO - N&T" });
    expect(d?.rows[0]?.jaren[0]).toHaveLength(6);
    expect(parseExams("<!doctype html>")).toBeUndefined();
  });

  test("a missing newer window (HTML with status 200) falls back to the older one", async () => {
    const r = await call("duo_exams", {});
    expect(r.schooljaar).toBe("2024-2025");
    const files = world().calls.filter((c) => c.url.includes("duo.nl/open_onderwijsdata"));
    expect(files).toHaveLength(2);
  });
});

describe("duo_exams", () => {
  test("totals per school type from candidates and passes, with ranges where cells are hidden", async () => {
    const r = await call("duo_exams", { school: "00AH00", jaar: 2024 });
    expect(rows(r).map((x) => x.onderwijstype)).toEqual(["HAVO", "VWO"]);
    for (const row of rows(r)) expect(String(row.percentage)).toMatch(/^\d/);
    expect(String((r.totaal as Obj).kandidaten)).toContain("-");
  });

  test("a series per year names every school year", async () => {
    const r = await call("duo_exams", { school: "kottenpark", per: "jaar" });
    expect(rows(r).map((x) => x.schooljaar)).toEqual(["2020-2021", "2021-2022", "2022-2023", "2023-2024", "2024-2025"]);
  });

  test("a ranking needs a minimum number of candidates and says how many it left out", async () => {
    const all = await call("duo_exams", { per: "school", minKandidaten: 1 });
    const big = await call("duo_exams", { per: "school", minKandidaten: 50 });
    expect(rows(big).length).toBeLessThan(rows(all).length);
    expect((big.notes as string[]).join(" ")).toContain(`${rows(all).length - rows(big).length} group(s) with fewer than 50`);
  });

  test("gemeente and province selections", async () => {
    expect((await call("duo_exams", { gemeente: "GM0153", provincie: "Overijssel" })).gemeente).toBe("ENSCHEDE");
    const none = await call("duo_exams", { gemeente: "Zoetermeer" });
    expect((none.notes as string[]).join(" ")).toContain("No secondary school exam candidates");
  });

  test("unknown school, profile or year is an error", async () => {
    expect((await fails("duo_exams", { school: "nergens college" })).message).toContain("unknown school");
    expect((await fails("duo_exams", { profiel: "astrologie" })).message).toContain("unknown profiel");
    expect((await fails("duo_exams", { jaar: 2010 })).hint).toContain("2020-2021 to 2024-2025");
  });
});
