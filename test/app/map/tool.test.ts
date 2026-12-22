import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { mapGet, mapList, mapTool, type MapInput } from "../../../src/app/map/tool.ts";
import { compactYears, expandYears } from "../../../src/app/map/index-csv.ts";
import { RECORDED } from "../../../src/app/map/recorded-index.ts";
import { makeMetaSource } from "../../../src/app/registry.ts";
import { today } from "../../../src/lib/dates.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { formatResult } from "../../../src/format.ts";
import { runDriven, runDrivenExit, runTest, text, world, type Route } from "../../support/effect.ts";

const U = "https://cartomap.github.io/nl";

/** The live index: every recorded type with its years, plus a type regions.ts does not know. */
function liveCsv(): string {
  const rows = Object.entries(RECORDED).flatMap(([regio, r]) => expandYears(r.jaren).map((y) => `${regio},${y},${U}/wgs84/${regio}_${y}.geojson,${U}/rd/${regio}_${y}.geojson`));
  rows.push(`nieuwsoort,2025,${U}/wgs84/nieuwsoort_2025.geojson,${U}/rd/nieuwsoort_2025.geojson`);
  return ["region,year,wgs84,rd", ...rows].join("\n");
}

interface Site {
  /** Paths (after /nl/) that answer 404 on HEAD. */
  missing?: ReadonlySet<string>;
  /** HEAD sizes by path; others get 1000 000. */
  sizes?: Record<string, number>;
  indexDown?: boolean;
  headDown?: boolean;
}

function site(o: Site = {}): Route {
  return (u, c) => {
    if (u.hostname !== "cartomap.github.io") return undefined;
    if (o.indexDown) throw new TypeError("fetch failed");
    if (u.pathname === "/nl/index.csv") return text(liveCsv(), 200, "text/csv");
    const path = u.pathname.slice("/nl/".length);
    if (c.method !== "HEAD") return undefined;
    if (o.headDown) throw new TypeError("fetch failed");
    if (o.missing?.has(path)) return new Response(null, { status: 404 });
    return new Response(null, { status: 200, headers: { "content-length": String(o.sizes?.[path] ?? 1_000_000) } });
  };
}

type Row = Record<string, unknown>;

const TODAY = "2026-12-22T12:00:00Z";
/** The year the MCP tests (real clock) get by default. */
const CURRENT = Math.min(2027, Number(today().slice(0, 4)));

const list = (word?: string, o?: Site) => runDriven(mapList(word), { route: site(o) }) as Promise<Row & { typen: Row[] }>;
/** `get` as on `at` (ISO instant): the default year follows the clock, so it is pinned. */
const get = (input: Parameters<typeof mapGet>[0], o?: Site, at = TODAY) => runDriven(Effect.andThen(TestClock.setTime(Date.parse(at)), mapGet(input)), { route: site(o) }) as Promise<Row>;

const decode = Schema.decodeUnknownSync(mapTool.parameters as unknown as Schema.Decoder<MapInput>);

const GET = { projectie: "wgs84", formaat: "geojson" } as const;

async function failure(effect: Effect.Effect<unknown, unknown, never> | ReturnType<typeof mapGet>, o?: Site): Promise<unknown> {
  const exit = await runDrivenExit(effect as ReturnType<typeof mapGet>, { route: site(o) });
  if (!Exit.isFailure(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find(Cause.isFailReason);
  return reason?.error;
}

describe("list", () => {
  test("all types: one row each, what it is, code, years, numbers of the newest year", async () => {
    const r = await list();
    expect(r.index).toMatch(/^live, opgehaald \d{4}-\d{2}-\d{2}$/);
    expect(r.typen.length).toBe(37);
    const gm = r.typen.find((t) => t.regio === "gemeente");
    expect(gm).toMatchObject({ code: "GM (GM0014)", jaren: "1995-2027", features: 341, geojson_kb: 169, topojson_kb: 122, actueel: true });
    expect(String(gm?.wat)).toStartWith("Gemeenten:");
    const pc = r.typen.find((t) => t.regio === "postcode4");
    expect(pc?.code).toBe("postcode (1184)");
    expect(r.gebruik).toContain("dutch_data_map regio=<regio>");
    expect(r.bron).toBe(`${U}/`);
    expect(String(r.attributie)).toContain("CC BY 4.0");
  });

  test("a live type without a description is listed as niet beschreven", async () => {
    const r = await list();
    const nieuw = r.typen.find((t) => t.regio === "nieuwsoort");
    expect(nieuw).toMatchObject({ wat: "niet beschreven", jaren: "2025" });
    expect(nieuw?.features).toBeUndefined();
  });

  test("a word filters on type name and description, accents ignored", async () => {
    // brandweerregio's description names the veiligheidsregio that followed it
    expect((await list("veiligheid")).typen.map((t) => t.regio)).toEqual(["brandweerregio", "veiligheidsregio"]);
    expect((await list("COÖRDINATIE")).typen.map((t) => t.regio)).toEqual(["regionaalmeld_coordinatiepunt"]);
    const police = (await list("politie")).typen.map((t) => t.regio);
    expect(police).toContain("politieregio");
    expect(police).toContain("regionale_eenheid");
    expect(police).not.toContain("gemeente");
  });

  test("a word that matches nothing: did you mean", async () => {
    const e = await failure(mapList("gemeenet"));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("gemeenet");
    expect((e as ToolInputError).hint).toContain("gemeente");
  });

  test("a word nothing is near: how to list", async () => {
    const e = (await failure(mapList("xyzzyqq"))) as ToolInputError;
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.hint).toContain("without `regio`");
  });

  test("all 36 types in TOON stay under 8 KB (site down: the recorded index)", async () => {
    const r = await runDriven(mapList(undefined), { route: site({ indexDown: true }) });
    expect(((r as Row).typen as Row[]).length).toBe(36);
    expect(new TextEncoder().encode(formatResult(r, "toon")).length).toBeLessThan(8192);
  });
});

describe("get", () => {
  test("default: the current year, not a later one, wgs84, geojson: url, size from HEAD, features, key, joins", async () => {
    const r = await get({ regio: "gemeente", ...GET }, { sizes: { "wgs84/gemeente_2026.geojson": 173_115 } });
    expect(r).toMatchObject({
      url: `${U}/wgs84/gemeente_2026.geojson`,
      regio: "gemeente",
      jaar: 2026,
      projectie: "wgs84",
      formaat: "geojson",
      grootte_kb: 169,
      bron: `${U}/`,
    });
    expect(String(r.wat)).toStartWith("Gemeenten:");
    expect(r.sleutel).toBe("statcode, bv. GM0014; jrstatcode = jaar + statcode; statnaam = naam");
    expect(String(r.koppelen)).toContain("cbs_query");
    expect(String(r.koppelen)).toContain("politie_");
    expect(String(r.projectie_keuze)).toContain("EPSG:4326");
    expect(String(r.formaat_keuze)).toContain("topojson-client");
    expect(String(r.jaar_keuze)).toContain("herindelingen");
    expect(String(r.let)).toContain("api.pdok.nl/cbs/gebiedsindelingen/ogc/v1");
    expect(String(r.let)).toContain("gemeente_gegeneraliseerd");
    expect(String(r.attributie)).toContain("geen licentiebestand");
    expect(r.topojson_object).toBeUndefined();
    expect(r.index).toBeUndefined();
  });

  test("a later year is named, not used; the year turns at Amsterdam midnight", async () => {
    const before = await get({ regio: "gemeente", ...GET }, undefined, "2026-12-31T22:59:00Z");
    expect(before.jaar).toBe(2026);
    expect(before.opmerking).toBe("2027 bestaat ook (nog niet van kracht).");
    const after = await get({ regio: "gemeente", ...GET }, undefined, "2026-12-31T23:00:00Z");
    expect(after).toMatchObject({ jaar: 2027, features: 341 });
    expect(after.opmerking).toBeUndefined();
  });

  test("only later years exist: the earliest of them, and it says so", async () => {
    const r = await get({ regio: "nieuwsoort", ...GET }, undefined, "2024-06-01T12:00:00Z");
    expect(r.jaar).toBe(2025);
    expect(r.opmerking).toBe("Nog geen kaart voor 2024 of eerder: 2025 is de vroegste.");
  });

  test("an explicit later year is not remarked on", async () => {
    const r = await get({ regio: "gemeente", jaar: 2027, ...GET });
    expect(r.url).toBe(`${U}/wgs84/gemeente_2027.geojson`);
    expect(r.opmerking).toBeUndefined();
  });

  test("the HEAD is one request with Accept-Encoding identity", async () => {
    await get({ regio: "gemeente", ...GET });
    const heads = world().calls.filter((c) => c.method === "HEAD");
    expect(heads.map((c) => c.url)).toEqual([`${U}/wgs84/gemeente_2026.geojson`]);
    expect(heads[0]?.headers["accept-encoding"]).toBe("identity");
  });

  test("an alias word, an older year, rd and topojson", async () => {
    const r = await get({ regio: "Gemeenten", jaar: 2025, projectie: "rd", formaat: "topojson" });
    expect(r).toMatchObject({ url: `${U}/rd/gemeente_2025.topojson`, regio: "gemeente", jaar: 2025, projectie: "rd", formaat: "topojson", topojson_object: "gemeente_gegeneraliseerd" });
    expect(r.features).toBeUndefined();
    expect(String(r.projectie_keuze)).toContain("28992");
  });

  test("topojson_object of postcode4 carries the year; its key is postcode", async () => {
    const r = await get({ regio: "pc4", jaar: 2022, projectie: "wgs84", formaat: "topojson" });
    expect(r).toMatchObject({ regio: "postcode4", topojson_object: "postcode4_2022", sleutel: "postcode (getal)" });
    expect(String(r.let)).toContain("service.pdok.nl/cbs/postcode4/2022/wfs/v1_0");
  });

  test("a second call answers from the cache: no new index or HEAD", async () => {
    await runDriven(Effect.andThen(mapGet({ regio: "wijk", ...GET }), mapGet({ regio: "wijk", ...GET })), { route: site() });
    expect(world().calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(["GET /nl/index.csv", "HEAD /nl/wgs84/wijk_2026.geojson"]);
  });

  test("an unknown type: did you mean", async () => {
    const e = (await failure(mapGet({ regio: "gemeenet", ...GET }))) as ToolInputError;
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.hint).toContain("gemeente");
  });

  test("a year the type lacks: the nearest years and the range", async () => {
    const e = (await failure(mapGet({ regio: "toeristengroep", jaar: 2007, ...GET }))) as ToolInputError;
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("2007");
    expect(e.hint).toContain("2006");
    expect(e.hint).toContain("2009");
    expect(e.hint).toContain(compactYears(expandYears(RECORDED.toeristengroep?.jaren ?? "")));
    const late = (await failure(mapGet({ regio: "gemeente", jaar: 2030, ...GET }))) as ToolInputError;
    expect(late.hint).toContain("2027");
  });

  test("a file that answers 404: input error with the years", async () => {
    const e = (await failure(mapGet({ regio: "gemeente", jaar: 2025, projectie: "rd", formaat: "topojson" }), { missing: new Set(["rd/gemeente_2025.topojson"]) })) as ToolInputError;
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("rd/gemeente_2025.topojson");
    expect(e.hint).toContain("1995-2027");
  });

  test("HEAD fails for network reasons: url from the recorded index, with a note and the recorded size", async () => {
    const r = await get({ regio: "gemeente", jaar: 2027, ...GET }, { headDown: true });
    expect(r.url).toBe(`${U}/wgs84/gemeente_2027.geojson`);
    expect(String(r.opmerking)).toContain("opgenomen index van");
    expect(r.grootte_kb).toBe(169);
  });

  test("HEAD fails and the year is not the recorded newest: url, size unknown", async () => {
    const r = await get({ regio: "gemeente", jaar: 2020, ...GET }, { headDown: true });
    expect(r.url).toBe(`${U}/wgs84/gemeente_2020.geojson`);
    expect(r.grootte_kb).toBeUndefined();
    expect(String(r.opmerking)).toContain("opgenomen index");
  });

  test("HEAD fails and the file is not in the recorded index: the upstream error", async () => {
    const e = await failure(mapGet({ regio: "nieuwsoort", ...GET }), { headDown: true });
    expect(e).toBeInstanceOf(UpstreamError);
  });

  test("site down (index fetch fails, nothing cached): recorded index, the note, the PDOK route, no HEAD", async () => {
    const r = await get({ regio: "provincie", ...GET }, { indexDown: true });
    expect(r.url).toBe(`${U}/wgs84/provincie_2026.geojson`);
    expect(String(r.index)).toMatch(/^opgenomen kopie van \d{4}-\d{2}-\d{2} \(cartomap\.github\.io onbereikbaar\)$/);
    expect(String(r.let)).toContain("api.pdok.nl/cbs/gebiedsindelingen/ogc/v1");
    expect(r.grootte_kb).toBeUndefined();
    expect(world().calls.some((c) => c.method === "HEAD")).toBe(false);
  });

  test("site down, list: the note and the PDOK route too", async () => {
    const r = await runDriven(mapList("provincie"), { route: site({ indexDown: true }) });
    expect(String((r as Row).index)).toContain("onbereikbaar");
    expect(String((r as Row).pdok)).toContain("api.pdok.nl/cbs/gebiedsindelingen/ogc/v1");
  });
});

describe("the tool", () => {
  test("description opens with the use, under 420 bytes; regio is a word, mode follows from it", () => {
    expect(mapTool.name).toBe("dutch_data_map");
    expect(mapTool.description).toStartWith("Boundary map of the Netherlands (kaart, grenzen) as GeoJSON or TopoJSON: returns a direct download URL, never the file.");
    expect(new TextEncoder().encode(mapTool.description).length).toBeLessThan(420);
    expect(mapTool.alwaysLoad).toBe(true);
    expect(mapTool.positional).toEqual(["regio"]);
    const decoded = decode({});
    expect(decoded).toEqual({ projectie: "wgs84", formaat: "geojson" });
  });

  test("handler without regio lists, with a type returns the url", async () => {
    const listed = (await runDriven(mapTool.handler({ projectie: "wgs84", formaat: "geojson" }), { route: site() })) as Row;
    expect(Array.isArray(listed.typen)).toBe(true);
    const one = (await runDriven(mapTool.handler({ regio: "provincie", projectie: "wgs84", formaat: "geojson" }), { route: site() })) as Row;
    expect(one.url).toBe(`${U}/wgs84/provincie_${CURRENT}.geojson`);
  });

  test("jaar is bounded", () => {
    expect(() => decode({ jaar: 1989 })).toThrow();
    expect(() => decode({ jaar: 2101 })).toThrow();
  });
});

describe("aliases reach the tool through the MCP layer", () => {
  const V2025 = [McpProtocol.v2025_11_25] as const;
  const textOf = (content: ReadonlyArray<{ readonly type: string }>) => content.map((c) => (c.type === "text" ? (c as unknown as { text: string }).text : "")).join("\n");

  test("region, year, format, projection", () =>
    runDriven(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [makeMetaSource([])]), { protocols: V2025 });
        const r = yield* client.callTool({ name: "dutch_data_map", arguments: { region: "gemeente", year: 2025, format: "topojson", projection: "rd" } });
        expect(r.isError).toBe(false);
        expect(textOf(r.content)).toContain(`${U}/rd/gemeente_2025.topojson`);
        expect(textOf(r.content)).toContain("topojson_object: gemeente_gegeneraliseerd");
      }),
      { route: site() },
    ));

  test("type and level also name the regio; niveau too", () =>
    runDriven(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [makeMetaSource([])]), { protocols: V2025 });
        for (const key of ["type", "level", "niveau"]) {
          const r = yield* client.callTool({ name: "dutch_data_map", arguments: { [key]: "provincie" } });
          expect(textOf(r.content), key).toContain(`${U}/wgs84/provincie_${CURRENT}.geojson`);
        }
      }),
      { route: site() },
    ));

  test("no arguments: the list", () =>
    runTest(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [makeMetaSource([])]), { protocols: V2025 });
        const r = yield* client.callTool({ name: "dutch_data_map", arguments: {} });
        expect(textOf(r.content)).toContain("typen[37]");
      }),
      { route: site() },
    ));
});
