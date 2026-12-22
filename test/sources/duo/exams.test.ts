import { describe, expect, test } from "bun:test";
import { parseExams } from "../../../src/sources/duo/exams.ts";
import { text, world } from "../../support/effect.ts";
import { BO_ROWS, call, examCsv, exams, EXAMS, fails, missingFile, type Obj } from "./helpers.ts";

const rows = (r: Obj): Obj[] => r.rows as Obj[];

describe("exam file", () => {
  test("parses school years, sexes and hidden cells", () => {
    const d = parseExams(EXAMS);
    expect(d?.years).toEqual([2020, 2021, 2022, 2023, 2024]);
    expect(d?.rows[0]).toMatchObject({ brin: "00AH00", type: "HAVO", profiel: "HAVO - N&T" });
    expect(d?.rows[0]?.jaren[0]).toHaveLength(3);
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

const fileCalls = () => world().calls.filter((c) => c.url.includes(".csv")).length;

describe("pass rates", () => {
  const csv = examCsv([
    { brin: "16IH00", naam: "Ter Apel", type: "VWO", profiel: "VWO - N&T", cells: ["<5", "<5", "100"] },
    { brin: "16IH00", naam: "Ter Apel", type: "VWO", profiel: "VWO - N&G", cells: ["20", "20", "100"] },
    { brin: "20CQ00", naam: "AOG", type: "VWO", profiel: "VWO - E&M", cells: ["20", "10", "50"] },
    { brin: "20CQ00", naam: "AOG", type: "VWO", profiel: "VWO - C&M", cells: ["<5", "<5", "100"] },
    { brin: "30AA00", naam: "Midden", type: "VWO", profiel: "VWO - E&M", cells: ["25", "20", "80"] },
  ]);

  test("exact values: the percentage narrows the rate, the counts stay as wide", async () => {
    const r = await call("duo_exams", { per: "school", minKandidaten: 1 }, exams(csv));
    expect(rows(r).map((x) => [x.brin, x.kandidaten, x.geslaagd, x.percentage])).toEqual([
      ["16IH00", "21-24", "21-24", 100],
      ["30AA00", 25, 20, 80],
      ["20CQ00", "21-24", "11-14", "52.4-58.3"],
    ]);
    expect((r.totaal as Obj).percentage).toBe("77.6-79.5");
    expect((r.notes as string[]).join(" ")).toContain("Ranked on the lowest possible rate");
  });

  test("volgorde=laag puts the certainly lowest first", async () => {
    const r = await call("duo_exams", { per: "school", minKandidaten: 1, volgorde: "laag" }, exams(csv));
    expect(rows(r).map((x) => x.brin)).toEqual(["20CQ00", "30AA00", "16IH00"]);
    expect((r.notes as string[]).join(" ")).toContain("Ranked on the highest possible rate");
  });
});

describe("province", () => {
  test("follows the municipality of the exam row, also for a location that is gone", async () => {
    const csv = examCsv([
      { brin: "99ZZ00", naam: "Gesloten", gemeente: "ENSCHEDE", cells: ["10", "9", "90"] },
      { brin: "98YY00", naam: "Elders", gemeente: "'S-GRAVENHAGE", cells: ["10", "5", "50"] },
    ]);
    const tables = { "Alle vestigingen in het basisonderwijs": [...BO_ROWS.slice(0, 4), { ...BO_ROWS[4], PROVINCIE: "Zuid-Holland" }] };
    const r = await call("duo_exams", { per: "provincie" }, { ...exams(csv), tables });
    expect(rows(r).map((x) => [x.provincie, x.percentage])).toEqual([
      ["Overijssel", 90],
      ["Zuid-Holland", 50],
    ]);
  });
});

describe("profile filter and file errors", () => {
  test("says which profiles matched", async () => {
    const r = await call("duo_exams", { school: "00AH00", profiel: "N&T" });
    expect(r.profielen).toContain("HAVO - N&T / N&G");
  });

  test("a profile or school without words is an input error", async () => {
    for (const input of [{ profiel: "&" }, { school: "!!" }]) expect((await fails("duo_exams", input))._tag).toBe("SchemaError");
  });

  test.each([
    ["an outage page", () => text("<!doctype html>", 200, "text/html")],
    ["a changed header", () => text('"A";"B"', 200, "text/csv")],
    ["a redirect elsewhere", () => new Response(null, { status: 302, headers: { location: "/storing.html" } })],
    ["a 404", () => text("gone", 404, "text/plain")],
  ])("%s for the newest file is an error, never an older year", async (_what, answer) => {
    const other = (u: URL) => (u.pathname.includes("-2100.csv") ? answer() : undefined);
    expect((await fails("duo_exams", {}, { other }))._tag).toBe("UpstreamError");
    expect(fileCalls()).toBe(1);
  });

  test("three missing files is an error", async () => {
    const other = (u: URL) => (u.hostname === "duo.nl" ? missingFile(u) : undefined);
    expect((await fails("duo_exams", {}, { other })).message).toContain("no exam file found");
    expect(fileCalls()).toBe(3);
  });
});

describe("exam rows under a gemeente name the address list no longer has", () => {
  const csv = examCsv([
    { brin: "99ZZ00", naam: "Gesloten", gemeente: "ENSCHEDE", cells: ["10", "9", "90"] },
    { brin: "98YY00", naam: "Elders", gemeente: "OUDDORP", cells: ["10", "5", "50"] },
    { brin: "98YY00", naam: "Elders", gemeente: "OUDDORP", profiel: "HAVO - E&M", cells: ["10", "5", "50"] },
  ]);
  const noted = async (input: Obj) => ((await call("duo_exams", input, exams(csv))).notes as string[]).join(" ");

  test.each([{ gemeente: "Enschede" }, { provincie: "Overijssel" }])("are counted when a filter leaves them out: %o", async (input) => {
    expect(await noted(input)).toContain("2 rows (1 school location) name a gemeente that is not in today's address list (OUDDORP): not in this selection.");
  });

  test("are counted per provincie, where they stand under onbekend", async () => {
    expect(await noted({ per: "provincie" })).toContain("(OUDDORP): under provincie \"onbekend\".");
  });

  test("no note where no gemeente is matched or all are known", async () => {
    expect(await noted({})).not.toContain("address list");
    expect(await noted({ gemeente: "Enschede", school: "99ZZ" })).not.toContain("address list");
  });
});
