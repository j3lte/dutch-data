import { describe, expect, test } from "bun:test";
import { fixtureText } from "./helpers.ts";
import { columnIndex, looksLikeKnmiCsv, parseKnmiCsv } from "../../../src/sources/knmi/csv.ts";

describe("parseKnmiCsv daily (stns=ALL)", () => {
  const csv = parseKnmiCsv(fixtureText("all-daily.csv"));
  test("header: every station with coordinates and trimmed name", () => {
    expect(csv.stations).toHaveLength(51);
    expect(csv.stations.find((s) => s.code === 260)).toEqual({ code: 260, lon: 5.18, lat: 52.1, hoogteM: 1.9, naam: "De Bilt" });
    expect(csv.stations.find((s) => s.code === 235)?.naam).toBe("De Kooy Airport");
    expect(csv.stations.find((s) => s.code === 210)).toMatchObject({ naam: "VALKENBURG VK", hoogteM: -0.2 });
    expect(csv.stations.find((s) => s.code === 392)).toMatchObject({ lon: 6.056189, lat: 51.486836, hoogteM: 21.88 });
  });
  test("columns", () => {
    expect(csv.hourly).toBe(false);
    expect(csv.columns).toEqual(["TG", "RH", "SQ", "FG", "PG", "UG", "NG", "Q", "EV24"]);
  });
  test("rows: values by position, empty is null, dates sliced", () => {
    expect(csv.rows).toHaveLength(141);
    const r = csv.rows.find((x) => x.stn === 215 && x.datum === "2026-12-09");
    expect(r).toEqual({ stn: 215, datum: "2026-12-09", uur: null, v: [94, 35, 11, 51, 10197, 94, 8, 165, 2] });
    const ijmond = csv.rows.find((x) => x.stn === 209);
    expect(ijmond?.v.every((x) => x === null)).toBe(true);
    const ijmuiden = csv.rows.find((x) => x.stn === 225);
    expect(ijmuiden?.v).toEqual([null, null, null, 75, null, null, null, null, null]);
  });
  test("columnIndex", () => {
    expect(columnIndex(csv).get("FG")).toBe(3);
  });
});

describe("parseKnmiCsv hourly", () => {
  const csv = parseKnmiCsv(fixtureText("hourly-260.csv"));
  test("hour column and one station", () => {
    expect(csv.hourly).toBe(true);
    expect(csv.columns).toEqual(["T", "RH", "FH", "FX"]);
    expect(csv.stations).toEqual([{ code: 260, lon: 5.18, lat: 52.1, hoogteM: 1.9, naam: "De Bilt" }]);
  });
  test("rows carry the UT hour, trace stays -1 (conversion is vars.ts)", () => {
    expect(csv.rows[0]).toEqual({ stn: 260, datum: "2025-03-30", uur: 1, v: [80, 0, 60, 110] });
    expect(csv.rows[1]?.v[1]).toBe(-1);
    expect(csv.rows.at(-1)?.uur).toBe(24);
    expect(csv.rows).toHaveLength(48);
  });
});

describe("edge shapes", () => {
  test("header only (no rows) still has columns", () => {
    const csv = parseKnmiCsv("# STN,YYYYMMDD,   TG\n");
    expect(csv.columns).toEqual(["TG"]);
    expect(csv.rows).toEqual([]);
  });
  test("CRLF lines", () => {
    expect(parseKnmiCsv("# STN,YYYYMMDD,   TG\r\n  260,20250101,   12\r\n").rows[0]?.v).toEqual([12]);
  });
  test.each([
    ["real answer", "# x\n# STN,YYYYMMDD,   TG\n", true],
    ["html", "<!DOCTYPE html><html><body>moved</body></html>", false],
    ["empty", "", false],
  ])("looksLikeKnmiCsv: %s", (_n, text, ok) => {
    expect(looksLikeKnmiCsv(text)).toBe(ok);
  });
});
