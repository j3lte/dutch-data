import { describe, expect, test } from "bun:test";
import { assessedStamps, buckets, dailyLevels, type Coverage, type DayLevel, type Per } from "../../../src/sources/bodem/series.ts";
import { csvOf, fixtureText } from "./wells-helpers.ts";

describe("dailyLevels", () => {
  test("takes the best status per row and the median per day, without the control column", () => {
    const days = dailyLevels(
      csvOf([
        { t: "2025-03-01T12:00:00+01:00", v: 9, b: 1.0 },
        { t: "2025-03-01T13:00:00+01:00", v: 9, b: 1.4 },
        { t: "2025-03-01T14:00:00+01:00", c: 100 },
        { t: "2025-03-02T12:00:00+01:00", o: 2.0 },
        { t: "2025-03-02T13:00:00+01:00", o: 2.2 },
        { t: "2025-03-02T14:00:00+01:00", o: 8.0 },
        { t: "2025-03-03T12:00:00+01:00", c: 100 },
      ]),
    );
    expect(days).toEqual([
      { dag: "2025-03-01", mNAP: 1.2, status: "beoordeeld", grens: false },
      { dag: "2025-03-02", mNAP: 2.2, status: "onbekend", grens: false },
    ]);
  });

  test("a day with values of several statuses uses only the best one", () => {
    const [day] = dailyLevels(csvOf([{ t: "2025-03-01T01:00:00+01:00", o: 7 }, { t: "2025-03-01T02:00:00+01:00", v: 3 }, { t: "2025-03-01T03:00:00+01:00", o: 7 }]));
    expect(day).toEqual({ dag: "2025-03-01", mNAP: 3, status: "voorlopig", grens: false });
  });

  test("splits on the Dutch date of the stamp, also around the clock change, whatever the row order", () => {
    const days = dailyLevels(
      csvOf([
        { t: "2025-03-30T23:30:00+02:00", v: 4 },
        { t: "2025-03-30T01:30:00+01:00", v: 2 },
        { t: "2025-03-31T00:30:00+02:00", v: 6 },
        { t: "2025-03-29T23:30:00+01:00", v: 1 },
      ]),
    );
    expect(days.map((d) => [d.dag, d.mNAP])).toEqual([
      ["2025-03-29", 1],
      ["2025-03-30", 3],
      ["2025-03-31", 6],
    ]);
  });

  test("marks a day whose median is a bound", () => {
    const days = dailyLevels(
      csvOf([
        { t: "2025-03-01T01:00:00+01:00", v: 1, vNote: "kleinerDanLimietwaarde" },
        { t: "2025-03-02T01:00:00+01:00", b: 2, bNote: "groterDanLimietwaarde" },
        // the bound is not the median here
        { t: "2025-03-03T01:00:00+01:00", v: 1, vNote: "kleinerDanLimietwaarde" },
        { t: "2025-03-03T02:00:00+01:00", v: 2 },
        { t: "2025-03-03T03:00:00+01:00", v: 3 },
      ]),
    );
    expect(days.map((d) => d.grens)).toEqual([true, true, false]);
  });

  test("leaves a rejected value out", () => {
    expect(dailyLevels(csvOf([{ t: "2025-03-01T01:00:00+01:00", v: 50, vNote: "afgekeurd" }]))).toEqual([]);
  });

  test("a raw spike does not move the day value (GLD000000013726, 2023-11-04)", () => {
    const days = dailyLevels(fixtureText("series-piek.csv"));
    expect(days.map((d) => d.dag)).toEqual(["2023-11-03", "2023-11-04", "2023-11-05"]);
    expect(days[1]).toEqual({ dag: "2023-11-04", mNAP: 0.8, status: "voorlopig", grens: false });
  });

  test("reads the recorded double-status and bound series", () => {
    const dubbel = dailyLevels(fixtureText("series-dubbel.csv"));
    expect(dubbel[0]).toEqual({ dag: "1956-09-28", mNAP: 0.34, status: "beoordeeld", grens: false });
    expect(dailyLevels(fixtureText("series-limiet.csv")).some((d) => d.grens)).toBe(true);
  });
});

describe("assessedStamps", () => {
  test("names the measurements whose assessed cell is filled, and dailyLevels leaves those rows out whole", () => {
    const uit = csvOf([{ t: "2025-03-01T12:00:00+01:00", b: -1 }, { t: "2025-03-02T12:00:00+01:00", v: 5, vNote: "afgekeurd" }, { t: "2025-03-03T12:00:00+01:00", o: 5 }]);
    const dropped = assessedStamps(uit);
    const csv = csvOf([{ t: "2025-03-01T12:00:00+01:00", v: -1 }, { t: "2025-03-02T12:00:00+01:00", v: 2 }, { t: "2025-03-03T12:00:00+01:00", v: 3 }]);
    expect(dailyLevels(csv, dropped).map((d) => d.dag)).toEqual(["2025-03-02", "2025-03-03"]);
  });
  test("the unassessed copy of a dropped measurement at another hour goes too, an assessed or different value stays", () => {
    const dropped = assessedStamps(csvOf([{ t: "2025-07-01T12:00:00+02:00", b: -2.45 }, { t: "2025-07-02T12:00:00+02:00", b: -2.45 }, { t: "2025-07-03T12:00:00+02:00", b: -2.45 }]));
    const csv = csvOf([{ t: "2025-07-01T13:00:00+02:00", v: -2.45 }, { t: "2025-07-02T13:00:00+02:00", v: 0.3 }, { t: "2025-07-03T13:00:00+02:00", b: -2.45 }]);
    expect(dailyLevels(csv, dropped).map((d) => [d.dag, d.mNAP])).toEqual([["2025-07-02", 0.3], ["2025-07-03", -2.45]]);
  });
});

const kept = (uit: Parameters<typeof csvOf>[0], csv: Parameters<typeof csvOf>[0]) => dailyLevels(csvOf(csv), assessedStamps(csvOf(uit))).map((d) => [d.dag, d.mNAP]);

describe("which copies of a dropped measurement go", () => {
  const uit = [{ t: "2025-07-01T09:00:00+02:00", b: 1.5 }];

  test("the same instant and an equal value one hour later, not two hours later or one hour earlier", () => {
    expect(kept(uit, [{ t: "2025-07-01T09:00:00+02:00", v: 1.5 }, { t: "2025-07-01T10:00:00+02:00", v: 1.5 }])).toEqual([]);
    for (const hour of ["08", "11"]) expect(kept(uit, [{ t: `2025-07-01T${hour}:00:00+02:00`, v: 1.5 }])).toEqual([["2025-07-01", 1.5]]);
  });

  test("the same instant written with another offset", () => {
    expect(kept(uit, [{ t: "2025-07-01T08:00:00+01:00", v: 7 }])).toEqual([]);
  });

  test("the copy that falls on the next day", () => {
    expect(kept([{ t: "2025-07-01T23:30:00+02:00", b: 1.5 }], [{ t: "2025-07-02T00:30:00+02:00", v: 1.5 }])).toEqual([]);
  });
});

test("a cell of spaces is empty, and a row without a date is no value", () => {
  const csv = `${csvOf([])}\n2025-07-01T09:00:00+02:00, , ,   ,,,, ,\n,1,,,,,,,\n2025-07-02T09:00:00+02:00, 2 ,,,,,,,\n`;
  expect(dailyLevels(csv)).toEqual([{ dag: "2025-07-02", mNAP: 2, status: "voorlopig", grens: false }]);
});

test("an impossible date is no value, and drops no other one", () => {
  const row = (stamp: string) => `${csvOf([])}\n${stamp}T09:00:00+02:00,,,1,goedgekeurd,,,,\n`;
  expect(dailyLevels(row("2020-12-01"))).toHaveLength(1);
  expect(dailyLevels(row("2020-13-01"))).toEqual([]);
  expect(assessedStamps(row("2021-12-01")).size).toBe(2);
  expect(assessedStamps(row("2021-14-01")).size).toBe(0);
});

describe("onvolledig by the usual step of the months around", () => {
  const day = (dag: string): DayLevel => ({ dag, mNAP: 1, status: "beoordeeld", grens: false });
  /** Every `step` days of 2024, without the days `skip` names. */
  const every = (step: number, skip: (dag: string) => boolean = () => false) =>
    Array.from({ length: Math.ceil(366 / step) }, (_, i) => new Date(Date.UTC(2024, 0, 1 + i * step)).toISOString().slice(0, 10))
      .filter((d) => !skip(d))
      .map(day);
  const flagged = (days: readonly DayLevel[]) => rowsOf(days, "maand").filter((r) => r.onvolledig).map((r) => r.periode);

  test("one day of a month of daily values makes the month and the year incomplete", () => {
    const days = every(1, (d) => d > "2024-06-01" && d <= "2024-06-30");
    expect(flagged(days)).toEqual(["2024-06"]);
    expect(rowsOf(days, "jaar")[0]).toMatchObject({ maanden: 12, onvolledig: true });
    expect(rowsOf(every(1), "jaar")[0]).toMatchObject({ onvolledig: false });
  });

  test("the usual step comes from the whole series, not from the rows asked for", () => {
    const series = every(1, (d) => d > "2024-06-02" && d <= "2024-06-30");
    const june = series.filter((d) => d.dag.startsWith("2024-06"));
    expect(rowsOf(june, "maand", { series })[0]?.onvolledig).toBe(true);
  });

  test("readings every two weeks are complete, with one or two in a month", () => {
    const days = every(14, (d) => d === "2024-09-23");
    expect(days.filter((d) => d.dag.startsWith("2024-09"))).toHaveLength(1);
    expect(flagged(days)).toEqual([]);
    expect(rowsOf(days, "jaar")[0]).toMatchObject({ onvolledig: false });
  });

  test("the hand readings before a well got a logger are not incomplete", () => {
    const hand = Array.from({ length: 6 }, (_, i) => [`2024-0${i + 1}-14`, `2024-0${i + 1}-28`]).flat().map(day);
    const days = [...hand, ...every(1, (d) => d < "2024-07-01")];
    expect(flagged(days)).toEqual([]);
    expect(rowsOf(days, "jaar")[0]).toMatchObject({ onvolledig: false });
  });

  test.each([
    [32, false],
    [33, true],
  ])("a year with %i days between two values: onvolledig %p", (gap, expected) => {
    const next = new Date(Date.UTC(2024, 5, 16 + gap)).toISOString().slice(0, 10);
    const days = every(7, (d) => d >= "2024-06-16" && d <= next);
    const withEnds = [...days, day("2024-06-16"), day(next)].sort((a, b) => a.dag.localeCompare(b.dag));
    expect(rowsOf(withEnds, "jaar")[0]?.onvolledig).toBe(expected);
  });
});

/** Everything covers: a period is then incomplete only when it lacks months. */
const WIDE: Coverage = { today: "2030-01-01", first: "1900-01-01", last: "2029-12-31" };

function rowsOf(days: readonly DayLevel[], per: Per, cover: Partial<Coverage> = {}) {
  return buckets(days, per, { ...WIDE, ...cover });
}

describe("buckets", () => {
  const day = (dag: string, mNAP: number, status: DayLevel["status"] = "beoordeeld", grens = false) => ({ dag, mNAP, status, grens });

  // with a usual step of one day, three days of January and one of February are a small part of their month
  test("a month is the mean of its day values, a year the mean of its month means", () => {
    const days = [day("2025-01-01", 1), day("2025-01-02", 1), day("2025-01-03", 1), day("2025-02-01", 5, "voorlopig")];
    expect(rowsOf(days, "maand")).toEqual([
      { periode: "2025-01", gemMNAP: 1, laagsteDagMNAP: 1, hoogsteDagMNAP: 1, dagen: 3, dagenVoorlopig: 0, onvolledig: true, grenswaarde: null },
      { periode: "2025-02", gemMNAP: 5, laagsteDagMNAP: 5, hoogsteDagMNAP: 5, dagen: 1, dagenVoorlopig: 1, onvolledig: true, grenswaarde: null },
    ]);
    expect(rowsOf(days, "jaar")).toEqual([{ periode: "2025", gemMNAP: 3, laagsteDagMNAP: 1, hoogsteDagMNAP: 5, dagen: 4, dagenVoorlopig: 1, maanden: 2, onvolledig: true, grenswaarde: null }]);
  });

  test("a day bucket is the day itself, and twelve months make a year complete", () => {
    expect(rowsOf([day("2025-01-01", 1.5)], "dag")).toEqual([{ periode: "2025-01-01", gemMNAP: 1.5, laagsteDagMNAP: 1.5, hoogsteDagMNAP: 1.5, dagen: 1, dagenVoorlopig: 0, grenswaarde: null }]);
    const year = Array.from({ length: 12 }, (_, i) => day(`2024-${String(i + 1).padStart(2, "0")}-15`, i));
    expect(rowsOf(year, "jaar")[0]).toMatchObject({ gemMNAP: 5.5, maanden: 12, onvolledig: false });
  });

  test.each([
    ["laagste", [day("2025-01-01", 1, "beoordeeld", true), day("2025-01-02", 2), day("2025-01-03", 3)]],
    ["hoogste", [day("2025-01-01", 1), day("2025-01-02", 2), day("2025-01-03", 3, "beoordeeld", true)]],
    ["beide", [day("2025-01-01", 1, "beoordeeld", true), day("2025-01-02", 3, "beoordeeld", true)]],
    ["laagste", [day("2025-01-01", 1), day("2025-01-02", 1, "beoordeeld", true), day("2025-01-03", 3)]],
    [null, [day("2025-01-01", 1), day("2025-01-02", 2, "beoordeeld", true), day("2025-01-03", 3)]],
  ] as const)("grenswaarde %s", (expected, days) => {
    expect(rowsOf(days, "maand")[0]?.grenswaarde).toBe(expected);
  });

  test.each([
    ["a whole month", "maand", {}, false],
    ["cut by van", "maand", { van: "2024-05-02" }, true],
    ["van on its first day", "maand", { van: "2024-05-01" }, false],
    ["cut by tot", "maand", { tot: "2024-05-30" }, true],
    ["tot on its last day", "maand", { tot: "2024-05-31" }, false],
    ["not over yet", "maand", { today: "2024-05-31" }, true],
    ["over since a day", "maand", { today: "2024-06-01" }, false],
    ["series starting 16 days in", "maand", { first: "2024-05-17" }, false],
    ["series starting 17 days in", "maand", { first: "2024-05-18" }, true],
    ["series ending 16 days early", "maand", { last: "2024-05-15" }, false],
    ["series ending 17 days early", "maand", { last: "2024-05-14" }, true],
    ["a year without twelve months", "jaar", {}, true],
  ] as const)("onvolledig: %s", (_, per, cover, expected) => {
    expect(rowsOf([day("2024-05-15", 1)], per, cover)[0]?.onvolledig).toBe(expected);
  });

  test("a day row has no onvolledig", () => {
    expect(rowsOf([day("2024-05-15", 1)], "dag")[0]).not.toHaveProperty("onvolledig");
  });

  test("dagenOnbekend on every row as soon as one day is onbekend", () => {
    const rows = rowsOf([day("2024-05-15", 1), day("2024-06-15", 1, "onbekend")], "maand");
    expect(rows.map((r) => r.dagenOnbekend)).toEqual([0, 1]);
    expect(rowsOf([day("2024-05-15", 1)], "maand")[0]).not.toHaveProperty("dagenOnbekend");
  });

  test("no days, no rows", () => {
    expect(rowsOf([], "jaar")).toEqual([]);
  });
});
