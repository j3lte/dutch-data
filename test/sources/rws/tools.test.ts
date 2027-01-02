import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { sources } from "../../../src/app/registry.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { amsterdamIso } from "../../../src/lib/dates.ts";
import { source } from "../../../src/sources/rws/index.ts";
import { json, type Route, runDriven, type TestOptions, world } from "../../support/effect.ts";

type Obj = Record<string, unknown>;

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../fixtures/rws/${name}`, import.meta.url), "utf8"));
}
const CATALOG = fixture("catalog.json");

function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

/** Decode like the CLI, then run the handler. */
export function callE(name: string, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(fastRetry);
}
function call(name: string, input: Obj, route: Route, o: TestOptions = {}): Promise<Obj> {
  return runDriven(callE(name, input), { ...o, route });
}
function fails(name: string, input: Obj, route: Route): Promise<unknown> {
  return runDriven(Effect.orDie(Effect.flip(callE(name, input))), { route });
}
/** The catalog route plus `more`. */
function routes(more: Route = () => undefined): Route {
  return (u, c) => (u.pathname.endsWith("/OphalenCatalogus") ? json(CATALOG) : more(u, c));
}

describe("rws source", () => {
  test("registered, read-only tools", () => {
    expect(sources.some((src) => src.id === "rws" && src.tools.some((t) => t.name === "rws_locations"))).toBe(true);
    for (const t of source.tools) expect(t.readOnly).toBe(true);
  });
});

describe("rws_locations", () => {
  test("by name: code, naam, lat, lon, grootheden", async () => {
    const r = (await call("rws_locations", { query: "lobith" }, routes())) as { locaties: Obj[] };
    expect(r.locaties.map((l) => l.code)).toEqual(["lobith.bovenrijn.haven", "lobith.bovenrijn.tolkamer"]);
    expect(r.locaties[1]).toEqual({ code: "lobith.bovenrijn.tolkamer", naam: "Lobith Tolkamer", lat: 51.855, lon: 6.11, grootheden: ["OW:WATHTE", "OW:Q"] });
  });
  test("a cut list carries the total; grootheid in any case", async () => {
    const cut = await call("rws_locations", { query: "lobith", limit: 1 }, routes());
    expect(cut.totaal).toBe(2);
    expect((await call("rws_locations", { query: "lobith" }, routes())).totaal).toBeUndefined();
    const r = (await call("rws_locations", { query: "lobith", grootheid: "wathte" }, routes())) as { locaties: Obj[] };
    expect(r.locaties.map((l) => l.code)).toEqual(["lobith.bovenrijn.tolkamer"]);
  });
  test("narrowed to a grootheid", async () => {
    const r = (await call("rws_locations", { query: "lobith", grootheid: "WATHTE" }, routes())) as { locaties: Obj[] };
    expect(r.locaties.map((l) => l.code)).toEqual(["lobith.bovenrijn.tolkamer"]);
  });
  test("an upstream 500 is an UpstreamError", async () => {
    const e = await fails("rws_locations", { query: "lobith" }, () => json({}, 500));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(world().calls.length).toBeGreaterThan(0);
  });
  test("nothing found: an empty list with a hint in let", async () => {
    const r = await call("rws_locations", { query: "atlantis" }, routes());
    expect(r.locaties).toEqual([]);
    expect(String(r.let)).toContain("shorter");
  });
});

const LATEST = fixture("latest.json");

describe("rws_water_now", () => {
  const latestRoute = routes((u) => (u.pathname.endsWith("/OphalenLaatsteWaarnemingen") ? json(LATEST) : undefined));
  test("a location without recent data: named in a let note, not silently missing", async () => {
    const r = await call("rws_water_now", { locaties: ["hoekvanholland", "denhelder"] }, latestRoute);
    expect(String(r.let)).toContain("denhelder");
  });
  test("a value older than a few hours is named with its age", async () => {
    const newest = Math.max(...(LATEST as { WaarnemingenLijst: { MetingenLijst: { Tijdstip: string }[] }[] }).WaarnemingenLijst.flatMap((w) => w.MetingenLijst.map((m) => Date.parse(m.Tijdstip))));
    const ask = (now: number) => runDriven(Effect.andThen(TestClock.setTime(now), callE("rws_water_now", { locaties: ["hoekvanholland"] })), { clock: "test", route: latestRoute });
    expect(String((await ask(newest + 3_600_000)).let ?? "")).not.toContain("old");
    expect(String((await ask(newest + 30 * 3_600_000)).let)).toMatch(/hoekvanholland WATHTE \w+ is \d+ hours old/);
  });
  function series(procestype: string, hoedanigheid: string, tijd: string): unknown {
    return { Locatie: { Code: "hoekvanholland", Naam: "Hoek van Holland" }, AquoMetadata: { Grootheid: { Code: "WATHTE" }, Hoedanigheid: { Code: hoedanigheid }, ProcesType: procestype }, MetingenLijst: [{ Tijdstip: tijd, Meetwaarde: { Waarde_Numeriek: 1 } }] };
  }
  async function notes(...list: unknown[]): Promise<unknown> {
    const route = routes((u) => (u.pathname.endsWith("/OphalenLaatsteWaarnemingen") ? json({ Succesvol: true, WaarnemingenLijst: list }) : undefined));
    const now = Date.parse("2026-12-18T12:00:00Z");
    const r = await runDriven(Effect.andThen(TestClock.setTime(now), callE("rws_water_now", { locaties: ["hoekvanholland"] })), { clock: "test", route });
    return r.let;
  }
  test("an old series next to a current one of the same kind is not named", async () => {
    expect(await notes(series("meting", "NAP", "2026-12-18T11:50:00Z"), series("meting", "MSL", "2026-12-18T02:00:00Z"))).toBeUndefined();
  });
  test("the old series is named by procestype: a current verwachting does not excuse an old meting", async () => {
    expect(await notes(series("meting", "NAP", "2026-12-18T02:00:00Z"), series("verwachting", "NAP", "2026-12-18T13:00:00Z"))).toEqual(["Not current: hoekvanholland WATHTE meting is 10 hours old."]);
  });
  test("hoedanigheid is named when they differ", async () => {
    expect(await notes(series("meting", "NAP", "2026-12-18T02:00:00Z"), series("astronomisch", "MSL", "2026-12-18T02:00:00Z"))).toEqual([
      "Not current: hoekvanholland WATHTE meting NAP is 10 hours old, hoekvanholland WATHTE astronomisch MSL is 10 hours old.",
    ]);
  });
  test("grootheid in any case is asked as the catalogue spells it", async () => {
    await call("rws_water_now", { locaties: ["hoekvanholland"], grootheid: "wathte" }, latestRoute);
    const post = world().calls.find((c) => c.url.includes("OphalenLaatsteWaarnemingen"));
    expect(JSON.parse(post?.body ?? "{}").AquoPlusWaarnemingMetadataLijst).toEqual([{ AquoMetadata: { Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" } } }]);
  });
  test("resolves names, one POST with every code, rows for each", async () => {
    const r = (await call("rws_water_now", { locaties: ["Lobith", "hoekvanholland"] }, latestRoute)) as { waarnemingen: Obj[] };
    const posts = world().calls.filter((c) => c.url.includes("OphalenLaatsteWaarnemingen"));
    expect(posts).toHaveLength(1);
    const body = JSON.parse(posts[0]?.body ?? "{}") as { LocatieLijst: { Code: string }[]; AquoPlusWaarnemingMetadataLijst: unknown[] };
    expect(body.LocatieLijst.map((l) => l.Code)).toEqual(["hoekvanholland", "lobith.bovenrijn.tolkamer"]);
    expect(body.AquoPlusWaarnemingMetadataLijst).toEqual([{ AquoMetadata: { Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" } } }]);
    expect(new Set(r.waarnemingen.map((w) => w.locatie))).toEqual(new Set(["lobith.bovenrijn.tolkamer", "hoekvanholland"]));
  });
  test("the same locations in another order are one stored answer", async () => {
    const r = await runDriven(
      Effect.gen(function* () {
        yield* callE("rws_water_now", { locaties: ["Lobith", "hoekvanholland"] });
        yield* callE("rws_water_now", { locaties: ["hoekvanholland", "Lobith"] });
        return world().calls.filter((c) => c.url.includes("OphalenLaatsteWaarnemingen")).length;
      }),
      { route: latestRoute },
    );
    expect(r).toBe(1);
  });
  test("more than 10 locations: refused by the schema", async () => {
    const e = await fails("rws_water_now", { locaties: Array.from({ length: 11 }, (_, i) => `x${i}`) }, latestRoute);
    expect(e).toBeInstanceOf(Schema.SchemaError);
  });
  test("Succesvol false: a ToolInputError with the upstream message", async () => {
    const e = await fails("rws_water_now", { locaties: ["hoekvanholland"] }, routes((u) => (u.pathname.endsWith("/OphalenLaatsteWaarnemingen") ? json({ Succesvol: false, Foutmelding: "Geen gegevens gevonden" }) : undefined)));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toContain("Geen gegevens gevonden");
  });
});

describe("rws_water_series", () => {
  test("grootheid in any case is asked and echoed as the catalogue spells it", async () => {
    const answer = { Succesvol: true, WaarnemingenLijst: [{ AquoMetadata: { Eenheid: { Code: "cm" }, ProcesType: "meting" }, MetingenLijst: [{ Tijdstip: "2026-12-18T10:00:00.000+01:00", Meetwaarde: { Waarde_Numeriek: 1 } }] }] };
    const route = routes((u) => (u.pathname.endsWith("/OphalenWaarnemingen") ? json(answer) : undefined));
    const r = await call("rws_water_series", { locatie: "hoekvanholland", grootheid: "wathte", van: "2026-12-18", tot: "2026-12-19" }, route);
    expect(r.grootheid).toBe("WATHTE");
    const post = world().calls.find((c) => c.url.includes("/OphalenWaarnemingen"));
    expect(JSON.parse(post?.body ?? "{}").AquoPlusWaarnemingMetadata.AquoMetadata.Grootheid).toEqual({ Code: "WATHTE" });
  });

  const SERIES = { Succesvol: true, WaarnemingenLijst: [{ Locatie: { Code: "hoekvanholland", Naam: "Hoek van Holland" }, AquoMetadata: { Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" }, Hoedanigheid: { Code: "NAP" }, Eenheid: { Code: "cm" }, ProcesType: "verwachting" }, MetingenLijst: [{ Tijdstip: "2026-12-18T14:00:00.000+01:00", Meetwaarde: { Waarde_Numeriek: 12 } }, { Tijdstip: "2026-12-18T14:10:00.000+01:00", Meetwaarde: { Waarde_Numeriek: 15 } }] }] };
  test("no data (DD-API answers 204, empty body): ToolInputError, not an upstream refusal", async () => {
    const e = await fails("rws_water_series", { locatie: "hoekvanholland", soort: "verwachting", van: "2020-01-01", tot: "2020-01-02" }, routes((u) => (u.pathname.endsWith("/OphalenWaarnemingen") ? new Response(null, { status: 204 }) : undefined)));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("no observations");
  });
  test("a 400 with the DD-API's own message: ToolInputError carrying that message", async () => {
    const e = await fails("rws_water_series", { locatie: "hoekvanholland" }, routes((u) => (u.pathname.endsWith("/OphalenWaarnemingen") ? json({ period: "De startdatum mag niet na de einddatum zijn onder: Periode." }, 400) : undefined)));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("De startdatum mag niet na de einddatum");
  });
  test("rws_water_now: 204 is no observations too", async () => {
    const e = await fails("rws_water_now", { locaties: ["hoekvanholland"] }, routes((u) => (u.pathname.endsWith("/OphalenLaatsteWaarnemingen") ? new Response(null, { status: 204 }) : undefined)));
    expect(e).toBeInstanceOf(ToolInputError);
  });
  test("POSTs OphalenWaarnemingen with ProcesType and the period; returns the series", async () => {
    const r = (await call("rws_water_series", { locatie: "hoekvanholland", soort: "verwachting", van: "2026-12-18", tot: "2026-12-19" }, routes((u) => (u.pathname.endsWith("/OphalenWaarnemingen") ? json(SERIES) : undefined)))) as Obj;
    const post = world().calls.find((c) => c.url.endsWith("/OphalenWaarnemingen"));
    expect(JSON.parse(post?.body ?? "{}")).toEqual({
      Locatie: { Code: "hoekvanholland" },
      AquoPlusWaarnemingMetadata: { AquoMetadata: { Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" }, ProcesType: "verwachting" } },
      Periode: { Begindatumtijd: "2026-12-18T00:00:00.000+01:00", Einddatumtijd: "2026-12-19T00:00:00.000+01:00" },
    });
    expect(r).toEqual({
      locatie: "hoekvanholland",
      naam: "Hoek van Holland",
      grootheid: "WATHTE",
      eenheid: "cm",
      van: "2026-12-18T00:00:00.000+01:00",
      tot: "2026-12-19T00:00:00.000+01:00",
      series: [{ procestype: "verwachting", hoedanigheid: "NAP", resolutie: "raw", punten: [{ tijd: "2026-12-18T14:00:00+01:00", waarde: 12 }, { tijd: "2026-12-18T14:10:00+01:00", waarde: 15 }] }],      url: "https://rijkswaterstaatdata.nl/onze-data/waterdata/",
    });
  });
  test("deadlineSeconds 180", () => {
    expect(source.tools.find((t) => t.name === "rws_water_series")?.deadlineSeconds).toBe(180);
  });
});

describe("rws_water_series summary", () => {
  const MIN10 = 600_000;
  /** Like the DD-API: every 10 minutes from Begindatumtijd to Einddatumtijd, both included. */
  function seriesFor(body: string | undefined, v: (ms: number) => number = (ms) => Number(amsterdamIso(ms).slice(5, 7)) - 1): Response {
    const p = (JSON.parse(body ?? "{}") as { Periode: { Begindatumtijd: string; Einddatumtijd: string } }).Periode;
    const metingen = [];
    for (let ms = Date.parse(p.Begindatumtijd); ms <= Date.parse(p.Einddatumtijd); ms += MIN10) if (!Number.isNaN(v(ms))) metingen.push({ Tijdstip: new Date(ms).toISOString(), Meetwaarde: { Waarde_Numeriek: v(ms) } });
    return json({ Succesvol: true, WaarnemingenLijst: [{ AquoMetadata: { Eenheid: { Code: "cm" }, Hoedanigheid: { Code: "NAP" }, ProcesType: "meting" }, MetingenLijst: metingen }] });
  }
  const yearRoute = routes((u, c) => (u.pathname.endsWith("/OphalenWaarnemingen") ? seriesFor(c?.body as string | undefined) : undefined));
  const periods = (): { Begindatumtijd: string; Einddatumtijd: string }[] =>
    world()
      .calls.filter((c) => c.url.endsWith("/OphalenWaarnemingen"))
      .map((c) => (JSON.parse(c.body ?? "{}") as { Periode: { Begindatumtijd: string; Einddatumtijd: string } }).Periode);

  test("a full year in one call: four contiguous quarters, each value counted once", async () => {
    const r = (await call("rws_water_series", { locatie: "hoekvanholland", van: "2024-01-01", tot: "2025-01-01", samenvatting: true }, yearRoute)) as { series: Obj[] };
    const ps = periods();
    expect(ps).toHaveLength(4);
    expect(ps[0]?.Begindatumtijd).toBe("2024-01-01T00:00:00.000+01:00");
    expect(ps[3]?.Einddatumtijd).toBe("2025-01-01T00:00:00.000+01:00");
    expect(ps.map((p) => p.Begindatumtijd.slice(0, 10))).toEqual(["2024-01-01", "2024-04-01", "2024-07-01", "2024-10-01"]);
    for (let i = 1; i < 4; i++) expect(ps[i]?.Begindatumtijd).toBe(ps[i - 1]?.Einddatumtijd as string);
    expect(r.series).toHaveLength(1);
    expect(r.series[0]).toMatchObject({ procestype: "meting", hoedanigheid: "NAP", stapMinuten: 10, samenvatting: { n: 366 * 144, ontbrekend: 0, min: 0, max: 11, p50: 6 } });
    expect(r.series[0]?.punten).toBeUndefined();
  });
  test("boven alone: summary mode with the exceedance", async () => {
    const r = (await call("rws_water_series", { locatie: "hoekvanholland", van: "2024-01-01", tot: "2024-03-01", boven: 0 }, yearRoute)) as { series: Obj[] };
    // February (month 1) is above 0: 29 days of 144 values
    expect(r.series[0]?.boven).toEqual({ drempel: 0, aantalMetingen: 29 * 144, uren: 29 * 24, dagenMetOverschrijding: 29, eerste: "2024-02-01T00:00:00+01:00", laatste: "2024-02-29T23:50:00+01:00" });
  });
  test("over 366 days in summary mode, or over 93 without it: refused", async () => {
    expect(await fails("rws_water_series", { locatie: "hoekvanholland", van: "2024-01-01", tot: "2025-01-02", samenvatting: true }, yearRoute)).toBeInstanceOf(ToolInputError);
    const e = await fails("rws_water_series", { locatie: "hoekvanholland", van: "2024-01-01", tot: "2024-06-01" }, yearRoute);
    expect((e as ToolInputError).hint).toContain("samenvatting");
  });
  test("a quarter that fails: the whole call fails, never a partial summary", async () => {
    const route = routes((u, c) => {
      if (!u.pathname.endsWith("/OphalenWaarnemingen")) return undefined;
      return String(c?.body).includes('"Begindatumtijd":"2024-07-01') ? json({}, 500) : seriesFor(c?.body as string);
    });
    expect(await fails("rws_water_series", { locatie: "hoekvanholland", van: "2024-01-01", tot: "2025-01-01", samenvatting: true }, route)).toBeInstanceOf(UpstreamError);
  });
  test("a quarter without data (204): named in let; outside the series' span, so not in ontbrekend", async () => {
    const route = routes((u, c) => {
      if (!u.pathname.endsWith("/OphalenWaarnemingen")) return undefined;
      return String(c?.body).includes('"Begindatumtijd":"2024-01-01') ? new Response(null, { status: 204 }) : seriesFor(c?.body as string);
    });
    const r = (await call("rws_water_series", { locatie: "hoekvanholland", van: "2024-01-01", tot: "2024-07-01", samenvatting: true }, route)) as { series: Obj[]; let: string[] };
    expect(r.series[0]?.samenvatting).toMatchObject({ n: 91 * 144, ontbrekend: 0 });
    expect(r.series[0]?.eersteTijd).toBe("2024-04-01T00:00:00+02:00");
    expect(r.let.join(" ")).toContain("No data from 2024-01-01");
    expect(r.let.join(" ")).toContain("covers only 2024-04-01");
  });
  test.each([
    ["within a quarter", "2026-12-18T12:00:00Z", 1],
    ["a period that crosses into a new quarter: a request per quarter", "2027-01-01T12:00:00Z", 2],
  ])("meting with tot in the future: the period ends now, said in let (no future slots counted as missing), %s", async (_name, at, requests) => {
    const now = Date.parse(at);
    const day = (d: number): string => amsterdamIso(now + d * 86_400_000).slice(0, 10);
    const input = { locatie: "hoekvanholland", van: day(-2), tot: day(30), samenvatting: true };
    const r = (await runDriven(Effect.andThen(TestClock.setTime(now), callE("rws_water_series", input)), { route: yearRoute })) as { tot: string; let: string[]; series: Obj[] };
    expect(periods()).toHaveLength(requests);
    const end = Date.parse(periods().at(-1)?.Einddatumtijd ?? "");
    expect(end).toBeLessThanOrEqual(now + 60_000);
    expect(end).toBeGreaterThan(now - 600_000);
    expect(Date.parse(r.tot)).toBe(end);
    expect(r.let.join(" ")).toContain("future");
    expect(r.series[0]?.samenvatting).toMatchObject({ ontbrekend: 0 });
  });
  test("a series that stops before tot: named in let with its coverage", async () => {
    const route = routes((u, c) => (u.pathname.endsWith("/OphalenWaarnemingen") ? seriesFor(c?.body as string, (ms) => (ms < Date.parse("2024-01-10T00:00:00+01:00") ? 1 : Number.NaN)) : undefined));
    // NaN: no timestamp at all from 2024-01-10 on
    const r = (await call("rws_water_series", { locatie: "hoekvanholland", van: "2024-01-01", tot: "2024-01-20", samenvatting: true }, route)) as { let?: string[]; series: Obj[] };
    expect(r.series[0]).toMatchObject({ eersteTijd: "2024-01-01T00:00:00+01:00", laatsteTijd: "2024-01-09T23:50:00+01:00" });
    expect(String(r.let)).toContain("2024-01-09T23:50");
  });
  test("a quarter is stored: a second call over the same period makes no request", async () => {
    const input = { locatie: "hoekvanholland", van: "2024-01-01", tot: "2024-01-03", samenvatting: true };
    await runDriven(Effect.flatMap(callE("rws_water_series", input), () => callE("rws_water_series", input)), { route: yearRoute });
    expect(periods()).toHaveLength(1);
  });
  test("no data in any piece: ToolInputError like the plain series", async () => {
    const route = routes((u) => (u.pathname.endsWith("/OphalenWaarnemingen") ? new Response(null, { status: 204 }) : undefined));
    expect(await fails("rws_water_series", { locatie: "hoekvanholland", van: "2024-01-01", tot: "2025-01-01", samenvatting: true }, route)).toBeInstanceOf(ToolInputError);
  });
});

function hitsXml(n: number): Response {
  return new Response(`<wfs:FeatureCollection numberMatched="${n}" numberReturned="0"/>`, { headers: { "content-type": "application/xml" } });
}
/** BRON fake: hits by a function of the request, PDOK gemeentenaam Den Haag → 's-Gravenhage. */
function bron(hits: (p: URLSearchParams) => number, features: unknown[] = []): Route {
  return (u) => {
    if (u.hostname === "api.pdok.nl") return json({ response: { numFound: 1, docs: [{ gemeentenaam: u.searchParams.get("q") === "Den Haag" ? "'s-Gravenhage" : u.searchParams.get("q") }] } });
    if (!u.pathname.endsWith("/verkeersongevallen_nederland/ows")) return undefined;
    if (u.searchParams.get("resultType") === "hits") return hitsXml(hits(u.searchParams));
    return json({ type: "FeatureCollection", features });
  };
}
function bronCalls(): URLSearchParams[] {
  return world().calls.filter((c) => c.url.includes("verkeersongevallen")).map((c) => new URL(c.url).searchParams);
}
const FEATURE = { geometry: { type: "Point", coordinates: [5.1, 52.1] }, properties: { jaar_ongeval: 2024, verkeersongeval_afloop: "Dodelijk", gemeente: "Utrecht" } };

describe("rws_accident_count", () => {
  test("a gemeente by its common name: PDOK's spelling, one hits call, exact count", async () => {
    const r = await call("rws_accident_count", { gemeente: "Den Haag", jaar: 2024 }, bron(() => 5093));
    expect(r.aantal).toBe(5093);
    expect(r.filter).toEqual({ jaar: 2024, gemeente: "'s-Gravenhage" });
    expect(String(r.bron)).toContain("verkeersongevallen_nederland");
    const c = bronCalls();
    expect(c).toHaveLength(1);
    expect(c[0]?.get("cql_filter")).toBe("gemeente = '''s-Gravenhage'");
    expect(c[0]?.get("typeNames")).toBe("ongevallen_2024");
  });
  test("groepeerOp afloop: one hits call per value plus the total; rows without a value reported", async () => {
    const byAfloop: Record<string, number> = { Dodelijk: 7, Letsel: 300, "Uitsluitend materiele schade": 2700 };
    const r = await call(
      "rws_accident_count",
      { gemeente: "Utrecht", groepeerOp: "afloop" },
      bron((p) => {
        const m = /verkeersongeval_afloop = '([^']+)'/.exec(p.get("cql_filter") ?? "");
        return m ? (byAfloop[m[1] ?? ""] ?? 0) : 3101;
      }),
    );
    expect(r.groepen).toEqual([
      { groep: "dodelijk", aantal: 7 },
      { groep: "letsel", aantal: 300 },
      { groep: "ums", aantal: 2700 },
      { groep: "zonder waarde", aantal: 94 },
    ]);
    expect(r.totaal).toBe(3101);
    expect(bronCalls()).toHaveLength(4);
  });
  test("groepeerOp jaar over 2022-2024: the per-year typeNames, total is their sum", async () => {
    const r = await call("rws_accident_count", { jaar: 2022, jaarTot: 2024, groepeerOp: "jaar", afloop: "dodelijk" }, bron((p) => Number((p.get("typeNames") ?? "").slice(-4)) - 2000));
    expect(r.groepen).toEqual([
      { groep: "2022", aantal: 22 },
      { groep: "2023", aantal: 23 },
      { groep: "2024", aantal: 24 },
    ]);
    expect(r.totaal).toBe(69);
    expect(bronCalls().map((p) => p.get("typeNames"))).toEqual(["ongevallen_2022", "ongevallen_2023", "ongevallen_2024"]);
    expect(bronCalls().every((p) => p.get("cql_filter") === "verkeersongeval_afloop = 'Dodelijk'")).toBe(true);
  });
  test("grouping on a field that is also a filter is refused (groups would count outside the filter)", async () => {
    for (const input of [{ afloop: "dodelijk", groepeerOp: "afloop" }, { provincie: "Utrecht", groepeerOp: "provincie" }, { bebouwdeKom: true, groepeerOp: "bebouwdeKom" }]) {
      const e = await fails("rws_accident_count", input, bron(() => 1));
      expect(e).toBeInstanceOf(ToolInputError);
    }
    expect(bronCalls()).toHaveLength(0);
  });
  test("odd gemeente names reach the CQL as PDOK spells them, quotes doubled", async () => {
    const r = await call("rws_accident_count", { gemeente: "'s-Hertogenbosch" }, bron(() => 2000));
    expect(r.aantal).toBe(2000);
    expect(bronCalls()[0]?.get("cql_filter")).toBe("gemeente = '''s-Hertogenbosch'");
  });
  test("a nationwide count needs no filter", async () => {
    const r = await call("rws_accident_count", {}, bron(() => 126_380));
    expect(r.aantal).toBe(126_380);
    expect(bronCalls()[0]?.has("cql_filter")).toBe(false);
  });
  test("zero hits for a gemeente: a let note about the official spelling", async () => {
    const r = await call("rws_accident_count", { gemeente: "Atlantis" }, bron(() => 0));
    expect(r.aantal).toBe(0);
    expect(String(r.let)).toContain("official");
  });
  test("zero hits with a street name: the note covers the street, also grouped and in the list", async () => {
    for (const [name, input] of [["rws_accident_count", {}], ["rws_accident_count", { groepeerOp: "jaar" }], ["rws_accidents", { limit: 5 }]] as const) {
      const r = await call(name, { straatnaam: "Nergensweg", ...input }, bron(() => 0, []));
      expect(String(r.let)).toContain("straatnaam 'Nergensweg'");
    }
  });
  test("a year outside 2022-2024 is refused by the schema", async () => {
    expect(await fails("rws_accident_count", { jaar: 2021 }, bron(() => 1))).toBeInstanceOf(Schema.SchemaError);
  });
});

describe("rws_accidents", () => {
  test("no filter: ToolInputError, nothing fetched", async () => {
    const e = await fails("rws_accidents", {}, bron(() => 1));
    expect(e).toBeInstanceOf(ToolInputError);
    expect(bronCalls()).toHaveLength(0);
  });
  test("rows plus totaal when the page is full", async () => {
    const r = (await call("rws_accidents", { gemeente: "Utrecht", afloop: "dodelijk", limit: 1 }, bron(() => 7, [FEATURE]))) as { ongevallen: Obj[]; totaal: number };
    expect(r.ongevallen).toHaveLength(1);
    expect(r.ongevallen[0]).toMatchObject({ jaar: 2024, afloop: "Dodelijk", lat: 52.1, lon: 5.1 });
    expect(r.totaal).toBe(7);
    expect(bronCalls()[0]?.get("count")).toBe("1");
  });
  test("a short page needs no count call", async () => {
    const r = await call("rws_accidents", { gemeente: "Utrecht", limit: 5 }, bron(() => 7, [FEATURE]));
    expect(r.totaal).toBe(1);
    expect(bronCalls().filter((p) => p.get("resultType") === "hits")).toHaveLength(0);
  });
  test("limit at most 100", async () => {
    expect(await fails("rws_accidents", { gemeente: "Utrecht", limit: 101 }, bron(() => 1))).toBeInstanceOf(Schema.SchemaError);
  });
});

describe("catalog", () => {
  const lists = CATALOG as Record<string, unknown>;
  test.each<[string, Record<string, unknown>]>([
    ["any list", { Succesvol: false }],
    ["locations", { ...lists, LocatieLijst: [] }],
    ["what is measured", { ...lists, AquoMetadataLijst: undefined }],
    ["what is measured where", { ...lists, AquoMetadataLocatieLijst: undefined }],
  ])("a catalog answer without %s is an upstream error, not cached, not memoised", async (_name, damaged) => {
    let n = 0;
    const route: Route = (u) => (u.pathname.endsWith("/OphalenCatalogus") ? json(++n === 1 ? damaged : CATALOG) : undefined);
    const [first, second] = await runDriven(Effect.all([Effect.flip(callE("rws_locations", { query: "vlissingen" })), callE("rws_locations", { query: "vlissingen" })]), { route });
    expect(first).toBeInstanceOf(UpstreamError);
    expect((second as { locaties: unknown[] }).locaties.length).toBeGreaterThan(0);
    expect(n).toBe(2);
  });
});

describe("rws_raw", () => {
  test("rws_raw: a 200 without Succesvol is passed through; a non-JSON 400 is an input error with its text", async () => {
    const ok = await call("rws_raw", { dienst: "CheckWaarnemingenAanwezig", body: "{}" }, routes((u) => (u.pathname.endsWith("/CheckWaarnemingenAanwezig") ? json({ WaarnemingenAanwezig: "true" }) : undefined)));
    expect(ok.WaarnemingenAanwezig).toBe("true");
    const e = await fails("rws_raw", { dienst: "OphalenWaarnemingen", body: "{}" }, routes((u) => (u.pathname.endsWith("/OphalenWaarnemingen") ? new Response("Bad Request: body", { status: 400 }) : undefined)));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("Bad Request");
  });
  test("rws_raw: a 204 is the no-data answer, not a JSON refusal", async () => {
    const r = await call("rws_raw", { dienst: "OphalenWaarnemingen", body: "{}" }, routes((u) => (u.pathname.endsWith("/OphalenWaarnemingen") ? new Response(null, { status: 204 }) : undefined)));
    expect(r.Succesvol).toBe(false);
  });
  test("POSTs the JSON body verbatim to the named DD-API service; raw passthrough", async () => {
    const body = '{"LocatieLijst":[{"Code":"hoekvanholland"}]}';
    const r = await call("rws_raw", { dienst: "OphalenLaatsteWaarnemingen", body }, (u) => (u.pathname === "/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen" ? json({ Succesvol: true, WaarnemingenLijst: [] }) : undefined));
    expect(r).toEqual({ Succesvol: true, WaarnemingenLijst: [] });
    expect(world().calls[0]?.method).toBe("POST");
    expect(world().calls[0]?.body).toBe(body);
    expect(source.tools.find((t) => t.name === "rws_raw")?.raw).toBe(true);
  });
  test("the catalog service lives under METADATASERVICES", async () => {
    await call("rws_raw", { dienst: "OphalenCatalogus", body: "{}" }, (u) => (u.pathname === "/METADATASERVICES/OphalenCatalogus" ? json({ Succesvol: true }) : undefined));
    expect(world().calls).toHaveLength(1);
  });
  test("a body that is not JSON is a ToolInputError, nothing sent", async () => {
    const e = await fails("rws_raw", { dienst: "OphalenWaarnemingen", body: "Code=lobith" }, () => json({}));
    expect(e).toBeInstanceOf(ToolInputError);
    expect(world().calls).toHaveLength(0);
  });
});

describe("roads, assets, waterways and closures tools", () => {
  function decodes(name: string, input: Obj): boolean {
    return Schema.decodeUnknownExit(tool(name).parameters as unknown as Schema.Codec<unknown, unknown>)(input)._tag === "Success";
  }
  const gdrError: Route = (u) => (u.hostname === "geo.rijkswaterstaat.nl" ? json({ error: { code: 400, message: "Unable to complete operation." } }) : undefined);

  test("schemas accept the documented examples and refuse what they should", () => {
    expect(decodes("rws_road", { wegnummer: "A2", km: 45.3 })).toBe(true);
    expect(decodes("rws_road", { wegnummer: "A2", km: 500 })).toBe(false);
    expect(decodes("rws_assets", { soort: "brug_beweegbaar", wegnummer: "A7", alleenAantal: true })).toBe(true);
    expect(decodes("rws_assets", { soort: "brug" })).toBe(false);
    expect(decodes("rws_waterway_objects", { soort: "sluis", vaarweg: "Maas", metBedieningstijden: true })).toBe(true);
    expect(decodes("rws_waterway_objects", { soort: "bridge", naam: "x" })).toBe(false);
    expect(decodes("rws_closures", { van: "2026-12-20", tot: "2026-12-27T18:00", vaarweg: "Maas" })).toBe(true);
    expect(decodes("rws_closures", { van: "20-12-2026" })).toBe(false);
  });

  test("deadlines: the FIS tool gets 180 s (a cold list is 14 pages), the GDR and frp tools the default", () => {
    expect(tool("rws_waterway_objects").deadlineSeconds).toBe(180);
    for (const n of ["rws_road", "rws_assets", "rws_closures"]) expect(tool(n).deadlineSeconds).toBeUndefined();
  });

  test("rws_closures says Experimental in its title and description", () => {
    expect(tool("rws_closures").title?.startsWith("Experimental:")).toBe(true);
    expect(tool("rws_closures").description.startsWith("Experimental:")).toBe(true);
  });

  test("upstream errors stay UpstreamErrors", async () => {
    expect(await fails("rws_road", { wegnummer: "A2" }, gdrError)).toBeInstanceOf(UpstreamError);
    expect(await fails("rws_assets", { soort: "tunnel", alleenAantal: true }, gdrError)).toBeInstanceOf(UpstreamError);
    expect(await fails("rws_waterway_objects", { soort: "brug", naam: "erasmus" }, () => json({}, 500))).toBeInstanceOf(UpstreamError);
    expect(await fails("rws_closures", {}, () => json({}, 500))).toBeInstanceOf(UpstreamError);
  });

  test("bad input is a ToolInputError", async () => {
    expect(await fails("rws_road", { wegnummer: "Ringweg" }, gdrError)).toBeInstanceOf(ToolInputError);
    expect(await fails("rws_waterway_objects", { soort: "brug" }, gdrError)).toBeInstanceOf(ToolInputError);
    expect(await fails("rws_assets", { soort: "tunnel", gemeente: "Utrecht", bij: "Houten" }, gdrError)).toBeInstanceOf(ToolInputError);
  });
});

describe("url: where the data comes from (one field per result)", () => {
  const WATER = "https://rijkswaterstaatdata.nl/onze-data/waterdata/";
  const ACCIDENTS = "https://data.overheid.nl/dataset/53580-verkeersongevallen-nederland----ongevallen--rws-";
  const latestRoute = routes((u) => (u.pathname.endsWith("/OphalenLaatsteWaarnemingen") ? json(LATEST) : undefined));
  const seriesRoute = routes((u) => {
    if (!u.pathname.endsWith("/OphalenWaarnemingen")) return undefined;
    return json({ Succesvol: true, WaarnemingenLijst: [{ AquoMetadata: { Eenheid: { Code: "cm" }, Hoedanigheid: { Code: "NAP" }, ProcesType: "meting" }, MetingenLijst: [{ Tijdstip: "2026-12-18T14:00:00.000+01:00", Meetwaarde: { Waarde_Numeriek: 12 } }] }] });
  });

  test("rws_water_now: after bron; a location without a value too", async () => {
    const r = await call("rws_water_now", { locaties: ["Lobith"] }, latestRoute);
    expect(r.url).toBe(WATER);
    expect(Object.keys(r).slice(0, 2)).toEqual(["bron", "url"]);
    const missing = await call("rws_water_now", { locaties: ["hoekvanholland", "denhelder"] }, latestRoute);
    expect(missing.url).toBe(WATER);
  });
  test("rws_water_series: plain and summary", async () => {
    const plain = await call("rws_water_series", { locatie: "hoekvanholland", van: "2026-12-18", tot: "2026-12-19" }, seriesRoute);
    expect(plain.url).toBe(WATER);
    const summary = await call("rws_water_series", { locatie: "hoekvanholland", van: "2026-12-01", tot: "2026-12-10", samenvatting: true }, seriesRoute);
    expect(summary.url).toBe(WATER);
  });
  test("rws_locations: hits and nothing matched", async () => {
    expect((await call("rws_locations", { query: "lobith" }, routes())).url).toBe(WATER);
    expect((await call("rws_locations", { query: "atlantis" }, routes())).url).toBe(WATER);
  });
  test("rws_accident_count: plain, zero, grouped on a value, grouped per year", async () => {
    expect((await call("rws_accident_count", {}, bron(() => 5))).url).toBe(ACCIDENTS);
    expect((await call("rws_accident_count", { gemeente: "Atlantis" }, bron(() => 0))).url).toBe(ACCIDENTS);
    const grouped = await call("rws_accident_count", { gemeente: "Utrecht", groepeerOp: "afloop" }, bron(() => 3));
    expect(grouped.url).toBe(ACCIDENTS);
    expect(Object.keys(grouped).indexOf("url")).toBe(Object.keys(grouped).indexOf("bron") + 1);
    expect((await call("rws_accident_count", { jaar: 2022, jaarTot: 2024, groepeerOp: "jaar" }, bron(() => 3))).url).toBe(ACCIDENTS);
  });
  test("rws_accidents: rows and a short page", async () => {
    expect((await call("rws_accidents", { gemeente: "Utrecht", limit: 1 }, bron(() => 7, [FEATURE]))).url).toBe(ACCIDENTS);
    expect((await call("rws_accidents", { gemeente: "Utrecht", limit: 5 }, bron(() => 7, []))).url).toBe(ACCIDENTS);
  });
});

describe("rws_water_series: wind direction", () => {
  const catalog = CATALOG as { LocatieLijst: { Locatie_MessageID: number; Code: string }[]; AquoMetadataLijst: object[]; AquoMetadataLocatieLijst: object[] };
  const at = catalog.LocatieLijst.find((l) => l.Code === "hoekvanholland")?.Locatie_MessageID;
  const windy = {
    ...catalog,
    AquoMetadataLijst: [...catalog.AquoMetadataLijst, { AquoMetadata_MessageID: 9999, Compartiment: { Code: "LT" }, Grootheid: { Code: "WINDRTG" } }],
    AquoMetadataLocatieLijst: [...catalog.AquoMetadataLocatieLijst, { AquoMetaData_MessageID: 9999, Locatie_MessageID: at }],
  };
  const answer = {
    Succesvol: true,
    WaarnemingenLijst: [
      {
        AquoMetadata: { ProcesType: "meting", Eenheid: { Code: "graad" }, Grootheid: { Code: "WINDRTG" } },
        MetingenLijst: ["00:00", "00:10"].map((t, i) => ({ Tijdstip: `2026-12-01T${t}:00.000+01:00`, Meetwaarde: { Waarde_Numeriek: i ? 10 : 350 } })),
      },
    ],
  };
  const route: Route = (u) => (u.pathname.endsWith("/OphalenCatalogus") ? json(windy) : json(answer));

  test("the summary says it is a vector mean", async () => {
    const r = await call("rws_water_series", { locatie: "hoekvanholland", grootheid: "WINDRTG", compartiment: "LT", van: "2026-12-01", tot: "2026-12-01", samenvatting: true }, route);
    expect(r.series).toMatchObject([{ samenvatting: { gem: 0, n: 2 } }]);
    expect(String(r.let)).toContain("vector mean");
  });
});
