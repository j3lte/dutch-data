import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { amsterdamIso } from "../../../src/lib/dates.ts";
import { addDirection, DIRECTION_NOTE, meanDirection, seriesPeriod, shapeSeries } from "../../../src/sources/rws/series.ts";

const NOW = new Date("2026-12-18T12:00:00Z");

function every10min(startIso: string, n: number, v: (i: number) => number = (i) => i): { tijd: string; waarde: number | null }[] {
  const start = Date.parse(startIso);
  return Array.from({ length: n }, (_, i) => ({ tijd: amsterdamIso(start + i * 600_000), waarde: v(i) }));
}

function thrown(f: () => unknown): ToolInputError {
  try {
    f();
  } catch (e) {
    if (e instanceof ToolInputError) return e;
    throw e;
  }
  throw new Error("expected a ToolInputError");
}

describe("seriesPeriod", () => {
  test("defaults: meting the last 24 h, verwachting/astronomisch the next 48 h", () => {
    expect(seriesPeriod("meting", undefined, undefined, NOW)).toEqual({ van: "2026-12-17T13:00:00.000+01:00", tot: "2026-12-18T13:00:00.000+01:00" });
    expect(seriesPeriod("verwachting", undefined, undefined, NOW)).toEqual({ van: "2026-12-18T13:00:00.000+01:00", tot: "2026-12-20T13:00:00.000+01:00" });
    expect(seriesPeriod("astronomisch", undefined, undefined, NOW).tot).toBe("2026-12-20T13:00:00.000+01:00");
  });
  test("dates are local midnight with the offset of that day (DST)", () => {
    expect(seriesPeriod("meting", "2026-03-28", "2026-03-30", NOW)).toEqual({ van: "2026-03-28T00:00:00.000+01:00", tot: "2026-03-30T00:00:00.000+02:00" });
  });
  test("the default period moves in 10-minute steps, so repeated calls share a cache key", () => {
    const a = seriesPeriod("meting", undefined, undefined, new Date("2026-12-18T12:01:00Z"));
    const b = seriesPeriod("meting", undefined, undefined, new Date("2026-12-18T12:09:59Z"));
    expect(b).toEqual(a);
    expect(a.tot).toBe("2026-12-18T13:00:00.000+01:00");
  });
  test("a local date-time", () => {
    expect(seriesPeriod("meting", "2026-07-01T10:30", "2026-07-01T12:00", NOW)).toEqual({ van: "2026-07-01T10:30:00.000+02:00", tot: "2026-07-01T12:00:00.000+02:00" });
  });
  test("only van: until van + 24 h (meting) or + 48 h; only tot: 24 h before", () => {
    expect(seriesPeriod("meting", "2026-12-01", undefined, NOW).tot).toBe("2026-12-02T00:00:00.000+01:00");
    expect(seriesPeriod("meting", undefined, "2026-12-02", NOW).van).toBe("2026-12-01T00:00:00.000+01:00");
  });
  test("the same date for van and tot is that whole day (tot is exclusive), also on a 23-hour DST day", () => {
    expect(seriesPeriod("meting", "2026-12-01", "2026-12-01", NOW)).toEqual({ van: "2026-12-01T00:00:00.000+01:00", tot: "2026-12-02T00:00:00.000+01:00" });
    expect(seriesPeriod("meting", "2026-03-29", "2026-03-29", NOW)).toEqual({ van: "2026-03-29T00:00:00.000+01:00", tot: "2026-03-30T00:00:00.000+02:00" });
  });
  test("the same date-time for van and tot stays an error", () => {
    expect(() => seriesPeriod("meting", "2026-12-01T10:00", "2026-12-01T10:00", NOW)).toThrow(ToolInputError);
  });
  test("impossible date-times are refused, never a defect or a silent roll-over", () => {
    for (const bad of ["2026-01-01T25:00", "2026-01-01T10:61", "2026-02-30T10:00"]) expect(() => seriesPeriod("meting", bad, undefined, NOW)).toThrow(ToolInputError);
  });
  test("a date-time in the repeated October hour gets a valid offset", () => {
    expect(seriesPeriod("meting", "2026-10-25T02:30", "2026-10-25T04:00", NOW).van).toMatch(/^2026-10-25T02:30:00\.000\+0[12]:00$/);
  });
  test("more than 93 days, or van not before tot: refused", () => {
    expect(thrown(() => seriesPeriod("meting", "2026-01-01", "2026-04-05", NOW)).hint).toContain("93 days");
    expect(() => seriesPeriod("meting", "2026-01-01", "2026-04-04", NOW)).not.toThrow();
    expect(() => seriesPeriod("meting", "2026-01-02", "2026-01-01", NOW)).toThrow(ToolInputError);
  });
});

describe("shapeSeries", () => {
  test("≤ 300 points: raw, as they are", () => {
    const pts = every10min("2026-12-17T23:00:00Z", 145);
    const s = shapeSeries(pts);
    expect(s.resolutie).toBe("raw");
    expect(s.punten).toEqual(pts);
  });
  test("more, with ≤ 300 hour buckets: hourly min/gem/max/n", () => {
    const s = shapeSeries(every10min("2026-12-01T00:00:00Z", 1_000));
    expect(s.resolutie).toBe("uur");
    expect(s.punten[0]).toEqual({ tijd: "2026-12-01T01:00:00+01:00", min: 0, gem: 2.5, max: 5, n: 6 });
    expect(s.punten).toHaveLength(167);
  });
  test("more than 300 hour buckets: daily", () => {
    const s = shapeSeries(every10min("2026-01-01T00:00:00Z", 13_000));
    expect(s.resolutie).toBe("dag");
    expect((s.punten[0] as { tijd: string }).tijd).toBe("2026-01-01");
  });
  test("hour buckets are local: the 2026-03-29 02:00 hour does not exist", () => {
    const s = shapeSeries(every10min("2026-03-27T00:00:00Z", 1_000));
    const hours = (s.punten as { tijd: string }[]).map((p) => p.tijd);
    expect(hours).toContain("2026-03-29T01:00:00+01:00");
    expect(hours).toContain("2026-03-29T03:00:00+02:00");
    expect(hours.some((h) => h.startsWith("2026-03-29T02"))).toBe(false);
  });
  test("the repeated 2026-10-25 02:00 hour stays two buckets (+02:00, then +01:00)", () => {
    const pts = every10min("2026-10-24T22:00:00Z", 1000);
    const r = shapeSeries(pts);
    expect(r.resolutie).toBe("uur");
    const twos = (r.punten as { tijd: string }[]).map((b) => b.tijd).filter((t) => t.startsWith("2026-10-25T02:00"));
    expect(twos).toEqual(["2026-10-25T02:00:00+02:00", "2026-10-25T02:00:00+01:00"]);
  });
  test("missing values are skipped in raw points and in buckets", () => {
    const raw = shapeSeries([{ tijd: "2026-12-18T10:00:00+01:00", waarde: null }, { tijd: "2026-12-18T10:10:00+01:00", waarde: 4 }]);
    expect(raw.punten).toEqual([{ tijd: "2026-12-18T10:10:00+01:00", waarde: 4 }]);
    const b = shapeSeries(every10min("2026-12-01T00:00:00Z", 1_000, (i) => (i % 2 ? 1 : Number.NaN)).map((p) => ({ ...p, waarde: Number.isNaN(p.waarde) ? null : p.waarde })));
    expect(b.punten[0]).toMatchObject({ min: 1, max: 1, n: 3 });
  });
});

describe("shapeSeries: a direction", () => {
  test("buckets carry the vector mean and no min or max: 350° and 10° give 0°, not 180°", () => {
    const s = shapeSeries(every10min("2026-12-01T00:00:00Z", 1_000, (i) => (i % 2 ? 10 : 350)), true);
    expect(s.resolutie).toBe("uur");
    expect(s.punten[0]).toEqual({ tijd: "2026-12-01T01:00:00+01:00", gem: 0, n: 6 });
  });
  test("opposite directions have no mean", () => {
    const s = shapeSeries(every10min("2026-12-01T00:00:00Z", 1_000, (i) => (i % 2 ? 90 : 270)), true);
    expect(s.punten[0]).toMatchObject({ gem: null });
  });
});

describe("the period limit counts calendar days", () => {
  test("93 days over the autumn clock change pass, 94 do not", () => {
    expect(seriesPeriod("meting", "2025-08-01", "2025-11-02", NOW).tot).toBe("2025-11-02T00:00:00.000+01:00");
    expect(thrown(() => seriesPeriod("meting", "2025-08-01", "2025-11-03", NOW)).hint).toContain("93 days");
  });
});

describe("meanDirection", () => {
  test.each<[number[], number]>([
    [[120.1, 120.3], 120.2],
    [[0, 180, 90], 90],
    [[350, 10], 0],
    [[360, 360], 0],
    [[359.999, 359.999], 0],
    [[270], 270],
    [[359.99], 359.99],
    [[232.02], 232.02],
    [[232.17], 232.17],
  ])("%j → %d, without float noise, -0 or 360", (degrees, want) => {
    const v = { x: 0, y: 0 };
    for (const d of degrees) addDirection(v, d);
    expect(meanDirection(v, degrees.length)).toBe(want);
  });

  test("the note says a raw 360 is the same north as a mean of 0", () => {
    expect(DIRECTION_NOTE).toContain("360 in a raw point and 0 in a mean");
  });
});
