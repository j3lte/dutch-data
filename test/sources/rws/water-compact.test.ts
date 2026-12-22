import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { amsterdamIso } from "../../../src/lib/dates.ts";
import { source } from "../../../src/sources/rws/index.ts";
import { drive, json, type Route, runTest, type TestOptions, world } from "../../support/effect.ts";
import { readFileSync, writeFileSync } from "node:fs";

type Obj = Record<string, unknown>;

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../fixtures/rws/${name}`, import.meta.url), "utf8"));
}
const CATALOG = fixture("catalog.json");
const STEP = 600_000;
const DAY = 86_400_000;

function handlerOf(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}
function callE(input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const t = handlerOf("rws_water_series");
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 }));
}

interface Period {
  Begindatumtijd: string;
  Einddatumtijd: string;
}
const REFUSED = { period: "De startdatum mag niet na de einddatum zijn onder: Periode." };
/** Like the DD-API: a start after the end is a 400. */
function refused(a: number, b: number): Response | undefined {
  return a > b ? json(REFUSED, 400) : undefined;
}
function periodOf(body: string | undefined): [number, number] {
  const p = (JSON.parse(body ?? "{}") as { Periode: Period }).Periode;
  return [Date.parse(p.Begindatumtijd), Date.parse(p.Einddatumtijd)];
}

/** A deterministic gauge: 10-minute values with one-decimal levels, a gap, a doubtful, a missing and a not-normal value. */
function gaugeValue(ms: number): number {
  return Math.round(Math.sin(ms / 4_000_000) * 1000) / 10;
}
function code(ms: number): string | undefined {
  const k = (ms / STEP) % 1000;
  if (k === 7) return "50";
  if (k === 11) return "99";
  if (k === 13) return "25";
  return k % 2 === 0 ? undefined : "00";
}
function gaugeMetingen(from: number, to: number, skip: (ms: number) => boolean): Obj[] {
  const out: Obj[] = [];
  for (let ms = Math.ceil(from / STEP) * STEP; ms <= to; ms += STEP) {
    if (skip(ms)) continue;
    const q = code(ms);
    out.push({ Tijdstip: new Date(ms).toISOString(), Meetwaarde: { Waarde_Numeriek: q === "99" ? 999_999_999 : gaugeValue(ms) }, ...(q === undefined ? {} : { WaarnemingMetadata: { Kwaliteitswaardecode: q } }) });
  }
  return out;
}
const META = { Eenheid: { Code: "cm" }, Hoedanigheid: { Code: "NAP" }, ProcesType: "meting", Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" } };
/** Two series (a plain one and a method-bound one that stops early) with a gap of 25 hours in the first. */
function gaugeAnswer(from: number, to: number): Response {
  const gapA = Date.parse("2024-02-10T12:00:00Z");
  const stopB = Date.parse("2024-03-15T00:00:00Z");
  return json({
    Succesvol: true,
    WaarnemingenLijst: [
      { Locatie: { Code: "hoekvanholland" }, AquoMetadata: META, MetingenLijst: gaugeMetingen(from, to, (ms) => ms >= gapA && ms < gapA + 25 * 3_600_000) },
      { Locatie: { Code: "hoekvanholland" }, AquoMetadata: { ...META, WaardeBepalingsMethode: { Code: "F216", Omschrijving: "Q-f relatie F216" } }, MetingenLijst: gaugeMetingen(from, Math.min(to, stopB), () => false) },
    ],
  });
}
const gaugeRoute: Route = (u, c) => {
  if (u.pathname.endsWith("/OphalenCatalogus")) return json(CATALOG);
  if (!u.pathname.endsWith("/OphalenWaarnemingen")) return undefined;
  const [a, b] = periodOf(c.body);
  return refused(a, b) ?? gaugeAnswer(a, b);
};

function run(input: Obj, o: TestOptions = {}): Promise<Obj> {
  return runTest(drive(callE(input)), { ...o, clock: "test", route: gaugeRoute });
}
function posts(): number {
  return world().calls.filter((c) => c.url.endsWith("/OphalenWaarnemingen")).length;
}

const CASES: Record<string, Obj> = {
  plainShort: { locatie: "hoekvanholland", van: "2024-02-09", tot: "2024-02-12" },
  plainAcrossQuarters: { locatie: "hoekvanholland", van: "2024-03-01", tot: "2024-04-15" },
  thresholds: { locatie: "hoekvanholland", van: "2024-02-15", tot: "2024-05-15", boven: 30, onder: -30 },
  samenvatting: { locatie: "hoekvanholland", van: "2024-01-01", tot: "2024-07-01", samenvatting: true },
};

describe("characterisation: rws_water_series output", () => {
  for (const [name, input] of Object.entries(CASES)) {
    test(name, async () => {
      const r = await run(input);
      if (process.env.WRITE_CHAR) {
        const file = new URL("../../fixtures/rws/water-characterisation.json", import.meta.url);
        const all = JSON.parse(readFileSync(file, "utf8").trim() || "{}") as Obj;
        writeFileSync(file, JSON.stringify({ ...all, [name]: r }, null, 1));
      } else expect(r).toEqual((fixture("water-characterisation.json") as Obj)[name] as Obj);
    });
  }
});

/** One plain 10-minute series for whatever period is asked: what a busy gauge answers. */
const singleRoute: Route = (u, c) => {
  if (u.pathname.endsWith("/OphalenCatalogus")) return json(CATALOG);
  if (!u.pathname.endsWith("/OphalenWaarnemingen")) return undefined;
  const [a, b] = periodOf(c.body);
  return refused(a, b) ?? json({ Succesvol: true, WaarnemingenLijst: [{ Locatie: { Code: "hoekvanholland" }, AquoMetadata: META, MetingenLijst: gaugeMetingen(a, b, () => false) }] });
};

interface StoredRow {
  key: string;
  rawBytes: number;
  ttlMs: number;
}
const storedRows = Effect.gen(function* () {
  const store = yield* CacheStore;
  return (yield* store.query("rws", "SELECT key, raw_bytes AS rawBytes, fresh_until - fetched_at AS ttlMs FROM entries WHERE key NOT LIKE 'catalog%'")) as StoredRow[];
});

describe("compact cache entries", () => {
  test("a 93-day 10-minute series is stored compactly, not as megabytes of DD-API text", async () => {
    const rows = await runTest(
      drive(Effect.flatMap(callE({ locatie: "hoekvanholland", van: "2024-01-01", tot: "2024-04-03" }), () => storedRows)),
      { clock: "test", route: singleRoute },
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.rawBytes).toBeLessThan(300_000);
  });

  test("a summary with another threshold makes no request", async () => {
    const base = { locatie: "hoekvanholland", van: "2024-01-01", tot: "2025-01-01" };
    let first = 0;
    const r = await runTest(
      drive(
        Effect.gen(function* () {
          yield* callE({ ...base, samenvatting: true });
          first = posts();
          return yield* callE({ ...base, boven: 30 });
        }),
      ),
      { clock: "test", route: gaugeRoute },
    );
    expect(first).toBe(4);
    expect(posts()).toBe(4);
    const row = (r.series as Obj[])[0] as Obj;
    expect(row.boven).toMatchObject({ drempel: 30 });
  });

  test("a period in the past is cached 30 days, one ending now 10 minutes, a forecast always 10 minutes", async () => {
    const rows = await runTest(
      drive(
        Effect.gen(function* () {
          yield* callE({ locatie: "hoekvanholland", van: "2024-02-09", tot: "2024-02-12" });
          yield* callE({ locatie: "hoekvanholland" });
          yield* callE({ locatie: "hoekvanholland", soort: "verwachting", van: "2024-02-09", tot: "2024-02-12" });
          return yield* storedRows;
        }),
      ),
      { clock: "test", route: singleRoute },
    );
    const past = rows.filter((r) => r.key.includes('"ProcesType":"meting"') && r.key.includes("2024-02-09"));
    const open = rows.filter((r) => r.key.includes('"ProcesType":"meting"') && !r.key.includes("2024-02-09"));
    const forecast = rows.filter((r) => r.key.includes('"ProcesType":"verwachting"'));
    expect(past.map((r) => r.ttlMs)).toEqual([30 * DAY]);
    expect(open.map((r) => r.ttlMs)).toEqual([600_000]);
    expect(forecast.map((r) => r.ttlMs)).toEqual([600_000]);
  });

  test("a period that ended under 48 hours ago still gets late measurements: 10 minutes, then 30 days", async () => {
    const NOW = Date.parse("2024-05-15T10:00:00Z");
    const rows = await runTest(
      drive(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          yield* callE({ locatie: "hoekvanholland", van: "2024-05-13", tot: "2024-05-14" });
          yield* callE({ locatie: "hoekvanholland", van: "2024-05-11", tot: "2024-05-12" });
          return yield* storedRows;
        }),
      ),
      { clock: "test", route: singleRoute },
    );
    expect(rows.find((r) => r.key.includes("2024-05-13"))?.ttlMs).toBe(600_000);
    expect(rows.find((r) => r.key.includes("2024-05-11"))?.ttlMs).toBe(30 * DAY);
  });

  test("tot is exclusive; the default period keeps the point at this moment", async () => {
    const times = (r: Obj): string[] => ((r.series as Obj[])[0]?.punten as { tijd: string }[]).map((p) => p.tijd);
    const day = await runTest(drive(callE({ locatie: "hoekvanholland", van: "2024-02-09", tot: "2024-02-10" })), { clock: "test", route: singleRoute });
    expect(times(day).at(-1)).toBe("2024-02-09T23:50:00+01:00");
    const last = await runTest(drive(Effect.andThen(TestClock.setTime(Date.parse("2024-05-15T10:00:00Z")), callE({ locatie: "hoekvanholland" }))), { clock: "test", route: singleRoute });
    expect(times(last).at(-1)).toBe("2024-05-15T12:00:00+02:00");
  });

  test("the past entry still answers after 11 minutes, the one ending now does not", async () => {
    const [afterPast, afterOpen] = await runTest(
      drive(
        Effect.gen(function* () {
          const past = { locatie: "hoekvanholland", van: "2024-02-09", tot: "2024-02-12" };
          yield* callE(past);
          yield* callE({ locatie: "hoekvanholland" });
          const n = posts();
          yield* TestClock.adjust("11 minutes");
          yield* callE(past);
          const afterPast = posts() - n;
          yield* callE({ locatie: "hoekvanholland" });
          return [afterPast, posts() - n - afterPast];
        }),
      ),
      { clock: "test", route: singleRoute },
    );
    expect(afterPast).toBe(0);
    expect(afterOpen).toBe(1);
  });

  test("up to 31 days: the exact period; longer: whole quarters", async () => {
    const periodsOf = (): string[] => world().calls.filter((c) => c.url.endsWith("/OphalenWaarnemingen")).map((c) => JSON.stringify(periodOf(c.body).map((ms) => new Date(ms).toISOString())));
    await runTest(drive(callE({ locatie: "hoekvanholland", van: "2024-02-09", tot: "2024-03-11" })), { clock: "test", route: singleRoute });
    expect(periodsOf()).toEqual([JSON.stringify(["2024-02-08T23:00:00.000Z", "2024-03-10T23:00:00.000Z"])]);
    await runTest(drive(callE({ locatie: "hoekvanholland", van: "2024-02-09", tot: "2024-03-12" })), { clock: "test", route: singleRoute });
    expect(periodsOf()).toEqual([JSON.stringify(["2023-12-31T23:00:00.000Z", "2024-03-31T22:00:00.000Z"])]);
  });

  test("a quarter that is past is stored 30 days; the one holding now 10 minutes and fetched only up to now", async () => {
    const NOW = Date.parse("2024-05-15T10:00:00Z");
    const rows = await runTest(
      drive(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          yield* callE({ locatie: "hoekvanholland", van: "2024-03-01", tot: "2024-05-16" });
          return yield* storedRows;
        }),
      ),
      { clock: "test", route: singleRoute },
    );
    const endOf = (key: string): number => Date.parse((JSON.parse(key.slice("chunk:".length)) as { Periode: Period }).Periode.Einddatumtijd);
    const chunks = rows.filter((r) => r.key.startsWith("chunk:"));
    expect(chunks.filter((r) => endOf(r.key) <= NOW).map((r) => r.ttlMs)).toEqual([30 * DAY]);
    expect(chunks.filter((r) => endOf(r.key) > NOW).map((r) => r.ttlMs)).toEqual([600_000]);
    const fetchedEnds = world()
      .calls.filter((c) => c.url.endsWith("/OphalenWaarnemingen"))
      .map((c) => periodOf(c.body)[1]);
    expect(Math.max(...fetchedEnds)).toBe(NOW);
  });

  test("a measured period whose tot lies in the next quarter: no chunk that starts after now is asked for", async () => {
    const NOW = Date.parse("2024-03-31T10:00:00Z");
    const r = await runTest(
      drive(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          return yield* callE({ locatie: "hoekvanholland", van: "2024-02-01", tot: "2024-04-10" });
        }),
      ),
      { clock: "test", route: singleRoute },
    );
    const periods = world()
      .calls.filter((c) => c.url.endsWith("/OphalenWaarnemingen"))
      .map((c) => periodOf(c.body));
    expect(periods).toHaveLength(1);
    expect(periods[0]?.[1]).toBe(NOW);
    expect((r.series as unknown[]).length).toBe(1);
  });

  test("an answer that succeeds with an empty list is no data and is not stored", async () => {
    const route: Route = (u) => (u.pathname.endsWith("/OphalenCatalogus") ? json(CATALOG) : u.pathname.endsWith("/OphalenWaarnemingen") ? json({ Succesvol: true, WaarnemingenLijst: [] }) : undefined);
    const out = await runTest(
      drive(
        Effect.gen(function* () {
          const e = yield* Effect.flip(callE({ locatie: "hoekvanholland", van: "2024-02-09", tot: "2024-02-12" }));
          return { e, rows: yield* storedRows };
        }),
      ),
      { clock: "test", route },
    );
    expect(String((out.e as Error).message)).toContain("no observations");
    expect(out.rows).toEqual([]);
  });

  test("series of one answer that differ only in Parameter stay apart, with all their points", async () => {
    const entry = (parameter: string, base: number): Obj => ({
      Locatie: { Code: "hoekvanholland" },
      AquoMetadata: { ...META, Parameter: { Code: parameter } },
      MetingenLijst: [0, 1, 2].map((i) => ({ Tijdstip: new Date(Date.parse("2024-02-09T12:00:00Z") + i * STEP).toISOString(), Meetwaarde: { Waarde_Numeriek: base + i } })),
    });
    const route: Route = (u) => (u.pathname.endsWith("/OphalenCatalogus") ? json(CATALOG) : u.pathname.endsWith("/OphalenWaarnemingen") ? json({ Succesvol: true, WaarnemingenLijst: [entry("A", 10), entry("B", 20)] }) : undefined);
    const r = await runTest(drive(callE({ locatie: "hoekvanholland", van: "2024-02-09", tot: "2024-02-12" })), { clock: "test", route });
    const values = (r.series as { punten: { waarde: number }[] }[]).map((s) => s.punten.map((p) => p.waarde));
    expect(values).toEqual([[10, 11, 12], [20, 21, 22]]);
    // same label, so the rows say what tells them apart
    expect((r.series as Obj[]).map((x) => x.parameter)).toEqual(["A", "B"]);
  });

  test("rows with distinct labels get no extra codes", async () => {
    const route: Route = (u) => (u.pathname.endsWith("/OphalenCatalogus") ? json(CATALOG) : u.pathname.endsWith("/OphalenWaarnemingen") ? json({ Succesvol: true, WaarnemingenLijst: [{ Locatie: { Code: "hoekvanholland" }, AquoMetadata: { ...META, Parameter: { Code: "A" } }, MetingenLijst: [{ Tijdstip: "2024-02-09T12:00:00.000Z", Meetwaarde: { Waarde_Numeriek: 1 } }] }] }) : undefined);
    const r = await runTest(drive(callE({ locatie: "hoekvanholland", van: "2024-02-09", tot: "2024-02-12" })), { clock: "test", route });
    expect(Object.keys((r.series as Obj[])[0] ?? {})).not.toContain("parameter");
  });

  test("the 31-day limit counts calendar days: October (with the clock change) like March", async () => {
    const lastEnd = (): string => {
      const calls = world().calls.filter((c) => c.url.endsWith("/OphalenWaarnemingen"));
      return (JSON.parse(calls[calls.length - 1]?.body ?? "{}") as { Periode: Period }).Periode.Einddatumtijd;
    };
    await runTest(drive(callE({ locatie: "hoekvanholland", van: "2024-10-01", tot: "2024-11-01" })), { clock: "test", route: singleRoute });
    expect(lastEnd()).toBe("2024-11-01T00:00:00.000+01:00");
    await runTest(drive(callE({ locatie: "hoekvanholland", van: "2024-10-01", tot: "2024-11-02" })), { clock: "test", route: singleRoute });
    expect(lastEnd()).toBe("2025-01-01T00:00:00.000+01:00");
  });
});
