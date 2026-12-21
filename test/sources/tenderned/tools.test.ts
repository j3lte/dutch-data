import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { source } from "../../../src/sources/tenderned/index.ts";
import { tools } from "../../../src/sources/tenderned/tools.ts";
import { drive, json, runTest, runTestExit, text, world, type Route } from "../../support/effect.ts";
import { callE, emptyBody, fixture, fixtureText, listPage, tnRoute, viaRunner, type Obj } from "./helpers.ts";

function tool(name: string) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
}

/** Run a tool through the schema and handler on the fake TenderNed; returns the result and the list/count queries seen. */
async function call(name: string, input: Obj, route: Route) {
  const queries: string[] = [];
  const spy: Route = (u, c) => {
    queries.push(`${u.pathname.replace("/papi/tenderned-rs-tns/v2", "")}${u.search}`);
    return route(u, c);
  };
  const out = (await runTest(drive(callE(tool(name), input)), { route: spy, clock: "test" })) as Obj;
  return { out, queries };
}

async function failure(name: string, input: Obj, route: Route): Promise<string> {
  const exit = await runTestExit(drive(callE(tool(name), input)), { route, clock: "test" });
  return JSON.stringify(exit);
}

const UTRECHT = "bc92f1f7ef587563dcb1295f3d23420d";
const buyersUtrecht = () => json(fixture("buyers-utrecht.json"));
const baseRoute = tnRoute({
  "/publicaties": () => listPage(123_456),
  "/aanbestedendediensten": buyersUtrecht,
});

describe("source", () => {
  test("metadata, four read-only tools, no raw tool", () => {
    expect(source.id).toBe("tenderned");
    expect(source.licence).toContain("CC0");
    expect(source.defaultTtlSeconds).toBe(900);
    expect(source.cacheMaxMb).toBe(30);
    expect(source.tools.map((t) => t.name)).toEqual(["tenderned_search", "tenderned_tender", "tenderned_count", "tenderned_buyers"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.raw).toBeUndefined();
    }
  });
  test("every parameter is described", () => {
    for (const t of source.tools) {
      const props = (inputJsonSchema(t.parameters) as { properties: Record<string, { description?: string }> }).properties;
      for (const [k, p] of Object.entries(props)) expect([`${t.name}.${k}`, Boolean(p.description)]).toEqual([`${t.name}.${k}`, true]);
    }
  });
});

describe("tenderned_search", () => {
  test("rows are uniform; null closing date stays null; Amsterdam offsets (winter and summer)", async () => {
    const { out } = await call("tenderned_search", {}, baseRoute);
    const rows = out.aanbestedingen as Obj[];
    expect(out.totaal).toBe(123_456);
    expect(out.pagina).toBe(1);
    expect(rows).toHaveLength(5);
    for (const r of rows) expect(Object.keys(r)).toEqual(Object.keys(rows[0] as Obj));
    expect(rows[0]).toMatchObject({ publicatieId: "455035", typeCode: "AGO", sluitingsDatum: null, url: "https://www.tenderned.nl/aankondigingen/overzicht/455035" });
    expect(rows[2]?.sluitingsDatum).toBe("2027-02-05T23:59:59+01:00");
    expect(rows[3]?.sluitingsDatum).toMatch(/\+0[12]:00$/);
    expect(String((rows[0] as Obj).beschrijving).length).toBeLessThanOrEqual(301);
  });

  test("defaults: newest first, page 0, 20 rows", async () => {
    const { queries } = await call("tenderned_search", {}, baseRoute);
    expect(queries).toEqual(["/publicaties?page=0&size=20"]);
  });

  test("filters, a resolved buyer and the sort go into one list query", async () => {
    const { out, queries } = await call("tenderned_search", { opdrachtgever: ["Utrecht"], zoek: "app", cpv: ["72000000"], publicatieType: ["AAO"], limit: 5, pagina: 3 }, baseRoute);
    expect(queries[1]).toBe(`/publicaties?search=app&aanbestedendeDienstId=${UTRECHT}&publicatieType=AAO&cpvCodes=72000000-0&sort=tappublicatiedatum&page=2&size=5`);
    expect(out.opdrachtgevers).toEqual([{ id: UTRECHT, naam: "Gemeente Utrecht" }]);
  });

  test("relevantie needs zoek", async () => {
    expect(await failure("tenderned_search", { sortering: "relevantie" }, baseRoute)).toContain("zoek");
    const { queries } = await call("tenderned_search", { sortering: "relevantie", zoek: "x" }, baseRoute);
    expect(queries[0]).toContain("sort=relevantie");
  });

  test("a page beyond 100 is refused with what is reachable", async () => {
    expect(await failure("tenderned_search", { pagina: 101 }, baseRoute)).toContain("100");
  });

  test("a period before 2018 carries the coverage note", async () => {
    const { out } = await call("tenderned_search", { van: "2015" }, baseRoute);
    expect(JSON.stringify(out.notes)).toContain("2018");
  });

  test("a 422 is a input error carrying TenderNed's message", async () => {
    const route = tnRoute({ "/publicaties": json({ message: "Invalid code XYZ" }, 422) });
    const r = await runTest(drive(viaRunner(tool("tenderned_search"), {})), { route, clock: "test" });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("Invalid code XYZ");
  });

  test("an empty 400 with buyer ids says the id is unknown", async () => {
    const route = tnRoute({ "/publicaties": emptyBody(400) });
    const r = await runTest(drive(viaRunner(tool("tenderned_search"), { opdrachtgever: ["a".repeat(32)] })), { route, clock: "test" });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("tenderned_buyers");
  });

  test("a 500 is isError", async () => {
    const route = tnRoute({ "/publicaties": json({}, 500) });
    const r = await runTest(drive(viaRunner(tool("tenderned_search"), {})), { route, clock: "test", env: {} });
    expect(r.isError).toBe(true);
  });

  test("the second identical call is served from cache", async () => {
    const route = baseRoute;
    const calls = await runTest(
      drive(Effect.gen(function* () {
        yield* callE(tool("tenderned_search"), {});
        yield* callE(tool("tenderned_search"), {});
        return world().calls.length;
      })),
      { route, clock: "test" },
    );
    expect(calls).toBe(1);
  });
});

describe("tenderned_buyers", () => {
  test("exact name first, then Gemeente-prefixed; limit cuts", async () => {
    const { out } = await call("tenderned_buyers", { naam: "Utrecht", limit: 3 }, baseRoute);
    const rows = out.opdrachtgevers as Obj[];
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({ id: UTRECHT, naam: "Gemeente Utrecht", plaats: "UTRECHT" });
    expect(out.totaal).toBe(40);
  });
});

describe("buyer resolution in search", () => {
  const denHaag = tnRoute({ "/publicaties": () => listPage(1), "/aanbestedendediensten": () => json(fixture("buyers-denhaag.json")) });

  test("a hex id passes through without a buyers request", async () => {
    const { queries } = await call("tenderned_search", { opdrachtgever: ["A".repeat(32)] }, denHaag);
    expect(queries.some((q) => q.startsWith("/aanbestedendediensten"))).toBe(false);
    expect(queries[0]).toContain(`aanbestedendeDienstId=${"a".repeat(32)}`);
  });

  test("Den Haag → Gemeente Den Haag", async () => {
    const { out } = await call("tenderned_search", { opdrachtgever: ["Den Haag"] }, denHaag);
    expect(out.opdrachtgevers).toEqual([{ id: "cc44ccc2ab433c2273525c98ab7ccc93", naam: "Gemeente Den Haag" }]);
  });

  test("no hits → input error", async () => {
    const none = tnRoute({ "/publicaties": () => listPage(1), "/aanbestedendediensten": () => json({ content: [], totalElements: 0 }) });
    expect(await failure("tenderned_search", { opdrachtgever: ["Nergens"] }, none)).toContain("no buyer named");
  });

  test("an ambiguous name lists candidates", async () => {
    const msg = await failure("tenderned_search", { opdrachtgever: ["Hogeschool"] }, denHaag);
    expect(msg).toContain("matches several");
  });
});

describe("tenderned_tender", () => {
  const route = tnRoute({
    "/publicaties/454829": () => json(fixture("detail-454829.json")),
    "/publicaties/454829/documenten": () => json(fixture("documenten-454829.json")),
    "/publicaties/454829/gerelateerd": () => json(fixture("gerelateerd-454866.json")),
    "/publicaties/454829/html": () => json({ html: fixtureText("notice-eforms.html") }),
  });

  test("shape: flattened fields, cpv, documents with absolute links, winners and amounts", async () => {
    const { out } = await call("tenderned_tender", { publicatieId: "454829" }, route);
    expect(out).toMatchObject({ publicatieId: "454829", typeCode: "AAO", niveauCode: "EU", procedureCode: "CCD", gegund: false });
    expect((out.cpv as Obj[])[0]).toEqual({ code: "45210000", omschrijving: "Bouwen van gebouwen", hoofd: true });
    expect(out.trefwoorden).toEqual(["Realisatie", "VO-school", "Sporthal", "Fietsenstalling"]);
    expect(String(out.pdf)).toStartWith("https://www.tenderned.nl/");
    expect(out.documentenTotaal).toBe(3);
    expect(JSON.stringify(out.documenten)).not.toContain('"/papi');
    expect(out.winnaars).toEqual([{ naam: "UH B.V.", perceel: "LOT-0000" }]);
    expect((out.bedragen as Obj[]).length).toBeGreaterThan(0);
    expect(out.tekst).toBeUndefined();
    expect(out.fout).toBeUndefined();
    expect((out.gerelateerd as Obj[])[0]?.publicatieId).toBe("436615");
  });

  test("the public URL works as id", async () => {
    const { out } = await call("tenderned_tender", { publicatieId: "https://www.tenderned.nl/aankondigingen/overzicht/454829" }, route);
    expect(out.publicatieId).toBe("454829");
  });

  test("tekst pages through the notice, contact details removed", async () => {
    const first = (await call("tenderned_tender", { publicatieId: "454829", tekst: true, chars: 100 }, route)).out;
    expect(String(first.tekst)).toHaveLength(100);
    expect(JSON.stringify(first.notes)).toContain("more text: offset 100");
    expect(JSON.stringify(first.notes)).toContain("contactgegevens");
    const all = (await call("tenderned_tender", { publicatieId: "454829", tekst: true, chars: 20_000 }, route)).out;
    expect(String(all.tekst)).not.toMatch(/@|\+31|Voorbeeld/);
    const next = (await call("tenderned_tender", { publicatieId: "454829", tekst: true, chars: 100, offset: 100 }, route)).out;
    expect(next.tekst).toBe(String(all.tekst).slice(100, 200));
  });

  test("an unknown id is an input error pointing at tenderned_search", async () => {
    expect(await failure("tenderned_tender", { publicatieId: "1" }, route)).toContain("tenderned_search");
  });

  test("a non-id is refused", async () => {
    expect(await failure("tenderned_tender", { publicatieId: "abc" }, route)).toContain("publicatieId");
  });

  test("a failing part is named in fout, the rest stays", async () => {
    const partial = tnRoute({
      "/publicaties/454829": () => json(fixture("detail-454829.json")),
      "/publicaties/454829/documenten": () => json({}, 500),
      "/publicaties/454829/gerelateerd": () => json([]),
      "/publicaties/454829/html": () => json({ html: fixtureText("notice-old.html") }),
    });
    const { out } = await call("tenderned_tender", { publicatieId: "454829" }, partial);
    expect(JSON.stringify(out.fout)).toContain("documenten");
    expect(out.publicatieId).toBe("454829");
    expect(out.winnaars).toEqual([]);
    expect(JSON.stringify(out.notes)).toContain("tekst=true");
  });
});

describe("tenderned_count", () => {
  function counting(by: (u: URL) => number): Route {
    return tnRoute({ "/publicaties": (u) => listPage(by(u), 1), "/aanbestedendediensten": buyersUtrecht });
  }
  const perType = (u: URL): number => ({ MAC: 1, VAK: 2, AAO: 30, REC: 4, AGO: 50, AAW: 6 })[u.searchParams.get("publicatieType") ?? ""] ?? 1000;

  test("no groupBy: one number", async () => {
    const { out, queries } = await call("tenderned_count", { cpv: ["72000000"] }, counting(() => 77));
    expect(out).toMatchObject({ totaal: 77 });
    expect(queries).toEqual(["/publicaties?cpvCodes=72000000-0&page=0&size=1"]);
  });

  test("groupBy publicatieType: one request per code and one for the total", async () => {
    const { out, queries } = await call("tenderned_count", { groupBy: "publicatieType", van: "2025" }, counting(perType));
    const groups = out.groepen as Obj[];
    expect(groups.map((g) => [g.waarde, g.aantal])).toEqual([["MAC", 1], ["VAK", 2], ["AAO", 30], ["REC", 4], ["AGO", 50], ["AAW", 6]]);
    expect(out.totaal).toBe(1000);
    expect(queries).toHaveLength(7);
    expect(queries[0]).toContain("publicatieDatumVanaf=2025-01-01");
  });

  test("groupBy jaar: the groups partition, so the total is their sum", async () => {
    const { out, queries } = await call("tenderned_count", { groupBy: "jaar", van: "2023", tot: "2025" }, counting(() => 10));
    expect((out.groepen as Obj[]).map((g) => g.waarde)).toEqual(["2023", "2024", "2025"]);
    expect(out.totaal).toBe(30);
    expect(queries).toHaveLength(3);
    expect(queries[1]).toContain("publicatieDatumVanaf=2024-01-01&publicatieDatumTot=2024-12-31");
  });

  test("groupBy maand", async () => {
    const { out } = await call("tenderned_count", { groupBy: "maand", van: "2025-11", tot: "2026-01" }, counting(() => 5));
    expect((out.groepen as Obj[]).map((g) => g.waarde)).toEqual(["2025-11", "2025-12", "2026-01"]);
  });

  test("groupBy jaar without a period covers the last years", async () => {
    const { out } = await call("tenderned_count", { groupBy: "jaar" }, counting(() => 1));
    expect((out.groepen as Obj[]).length).toBe(10);
  });

  test("too many years is refused", async () => {
    expect(await failure("tenderned_count", { groupBy: "jaar", van: "2000", tot: "2025" }, counting(() => 1))).toContain("12");
  });

  test("groupBy regio: provinces", async () => {
    const { out } = await call("tenderned_count", { groupBy: "regio" }, counting(() => 2));
    expect((out.groepen as Obj[]).length).toBe(12);
  });

  test("groupBy cpv needs the codes and counts each", async () => {
    const { out, queries } = await call("tenderned_count", { groupBy: "cpv", cpv: ["72000000", "45000000"] }, counting(() => 3));
    expect((out.groepen as Obj[]).map((g) => g.waarde)).toEqual(["72000000", "45000000"]);
    expect(queries.some((q) => q.includes("cpvCodes=72000000-0&cpvCodes=45000000-0"))).toBe(true);
    expect(await failure("tenderned_count", { groupBy: "cpv" }, counting(() => 3))).toContain("cpv");
  });

  test("groupBy opdrachtgever compares named buyers", async () => {
    const { out } = await call("tenderned_count", { groupBy: "opdrachtgever", opdrachtgever: ["Utrecht", "Gemeente Utrecht"] }, counting(() => 3));
    expect((out.groepen as Obj[]).length).toBeGreaterThan(0);
    expect(await failure("tenderned_count", { groupBy: "opdrachtgever", opdrachtgever: ["Utrecht"] }, counting(() => 3))).toContain("2 to");
  });

  test("a failing group request fails the call", async () => {
    const route = tnRoute({ "/publicaties": (u) => (u.searchParams.get("publicatieType") === "AAO" ? json({}, 500) : listPage(1, 1)) });
    const r = await runTest(drive(viaRunner(tool("tenderned_count"), { groupBy: "publicatieType" })), { route, clock: "test" });
    expect(r.isError).toBe(true);
  });
});

describe("MCP round trip", () => {
  function viaMcp(route: Route, name: string, input: Record<string, unknown>) {
    return runTest(
      drive(Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
        const listed = yield* client.listTools({});
        const result = yield* client.callTool({ name, arguments: input });
        return { names: listed.tools.map((t) => t.name), result };
      }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 }))),
      { route, clock: "test" },
    );
  }
  const textOf = (r: { content: readonly { type: string; text?: string }[] }): string => r.content.map((c) => c.text ?? "").join("\n");

  test("search answers as TOON with the notice rows", async () => {
    const { names, result } = await viaMcp(baseRoute, "tenderned_search", { zoek: "x" });
    expect(names).toEqual(["tenderned_search", "tenderned_tender", "tenderned_count", "tenderned_buyers"]);
    expect(result.isError).toBeFalsy();
    expect(textOf(result as never)).toContain("455035");
  });

  test("buyers answer with positional-free input", async () => {
    const { result } = await viaMcp(baseRoute, "tenderned_buyers", { naam: "Utrecht" });
    expect(textOf(result as never)).toContain("Gemeente Utrecht");
  });

  test("a 404 on a tender is an isError result", async () => {
    const { result } = await viaMcp(tnRoute({}), "tenderned_tender", { publicatieId: "12" });
    expect(result.isError).toBe(true);
  });
});
