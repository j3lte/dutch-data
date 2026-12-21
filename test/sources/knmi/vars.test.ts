import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { convert, DAILY_VARS, defaultCodes, expandVars, HOURLY_VARS, legend, requiredGroups, varDef } from "../../../src/sources/knmi/vars.ts";

function def(kind: "daily" | "hourly", code: string) {
  const d = varDef(kind, code);
  if (!d) throw new Error(`no ${code}`);
  return d;
}

describe("convert", () => {
  test.each([
    ["tenths of °C", "daily", "TG", 56, 5.6, false],
    ["negative tenths", "daily", "TN", -34, -3.4, false],
    ["tenths of m/s", "hourly", "FX", 110, 11, false],
    ["pressure", "daily", "PG", 10321, 1032.1, false],
    ["percent as is", "daily", "UG", 96, 96, false],
    ["octants as is", "daily", "NG", 8, 8, false],
    ["radiation as is", "daily", "Q", 102, 102, false],
    ["uurvak as is", "daily", "TXH", 15, 15, false],
    ["visibility code stays raw", "daily", "VVN", 13, 13, false],
    ["flag stays raw", "hourly", "R", 1, 1, false],
    ["wind direction 990 stays", "hourly", "DD", 990, 990, false],
    ["trace rain", "daily", "RH", -1, 0, true],
    ["trace sun", "hourly", "SQ", -1, 0, true],
    ["trace rain hourly", "hourly", "RH", -1, 0, true],
    ["zero rain is not trace", "daily", "RH", 0, 0, false],
    ["-1 on a variable without trace stays", "daily", "TN", -1, -0.1, false],
    ["missing", "daily", "TG", null, null, false],
  ] as const)("%s", (_n, kind, code, raw, value, trace) => {
    expect(convert(def(kind, code), raw)).toEqual({ value, trace });
  });
});

describe("expandVars", () => {
  test.each([
    ["daily default", "daily", undefined, ["TG", "TN", "TX", "RH", "SQ"]],
    ["empty is default", "daily", [], ["TG", "TN", "TX", "RH", "SQ"]],
    ["hourly default", "hourly", undefined, ["T", "RH", "FH", "FX"]],
    ["group", "daily", ["temperatuur"], ["TG", "TN", "TX"]],
    ["group folded", "daily", ["Temperatuur"], ["TG", "TN", "TX"]],
    ["code lower case", "daily", ["tg"], ["TG"]],
    ["wind group daily", "daily", ["wind"], ["FG", "FHX", "FXX", "DDVEC"]],
    ["zon group daily", "daily", ["zon"], ["SQ", "SP", "Q"]],
    ["group plus its code once", "daily", ["temperatuur", "TN", "RH"], ["TG", "TN", "TX", "RH"]],
    ["by code only: uurvak", "daily", ["TXH"], ["TXH"]],
    ["hourly weer", "hourly", ["weer"], ["M", "R", "S", "O", "Y"]],
    ["hourly wind", "hourly", ["wind"], ["DD", "FH", "FX"]],
    ["hourly temperature", "hourly", ["temperatuur"], ["T", "TD"]],
  ] as const)("%s", (_n, kind, names, codes) => {
    expect(expandVars(kind, names ? [...names] : undefined)).toEqual([...codes]);
  });

  test.each([
    ["daily", "temperatuurr", "temperatuur"],
    ["daily", "ZZZ", "Use a group"],
    ["hourly", "TG", "Use a group"],
  ] as const)("unknown %s name %s throws with a hint", (kind, name, hint) => {
    try {
      expandVars(kind, [name]);
      throw new Error("did not throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      expect((e as ToolInputError).hint).toContain(hint);
    }
  });

  test("defaultCodes returns a copy", () => {
    defaultCodes("daily").push("X");
    expect(defaultCodes("daily")).toHaveLength(5);
  });
});

describe("tables", () => {
  test("every code has a legend text", () => {
    for (const t of [DAILY_VARS, HOURLY_VARS]) for (const d of Object.values(t)) expect(d.uitleg.length).toBeGreaterThan(5);
  });
  test("trace only on RH, RHX, SQ", () => {
    const traced = (t: typeof DAILY_VARS) => Object.entries(t).filter(([, d]) => d.trace).map(([c]) => c);
    expect(traced(DAILY_VARS)).toEqual(["RH", "RHX", "SQ"]);
    expect(traced(HOURLY_VARS)).toEqual(["RH", "SQ"]);
  });
});

describe("legend", () => {
  test("only the codes in the result, with units", () => {
    expect(legend("daily", ["TG", "RH", "NG"])).toEqual({
      TG: "daily mean temperature, °C",
      RH: "daily precipitation, mm",
      NG: "daily mean cloud cover in octants (0-8; 9 = sky invisible), raw",
    });
  });
  test("hourly", () => {
    expect(legend("hourly", ["FX"])).toEqual({ FX: "highest wind gust in the hour, m/s" });
  });
  test("raw codes explain themselves", () => {
    expect(legend("daily", ["VVN"]).VVN).toContain("raw KNMI code");
  });
});

describe("requiredGroups", () => {
  test("distinct profile groups; codes without one add nothing", () => {
    expect(requiredGroups("daily", ["TG", "TN", "RH", "VVN", "Q"])).toEqual(["temperatuur", "neerslag", "straling"]);
  });
});
