import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { ttlSeconds } from "../../../src/sources/kiesraad/client.ts";
import { source } from "../../../src/sources/kiesraad/index.ts";
import { electionsTool, municipalitiesTool, resultsTool, stationsTool, trendTool } from "../../../src/sources/kiesraad/tools.ts";
import { drive, json, runDriven, testSession, type Route, type TestSession } from "../../support/effect.ts";
import { route } from "./fake.ts";

let session: TestSession | undefined;

afterEach(async () => {
  await session?.dispose();
  session = undefined;
});

type Row = Record<string, unknown>;
type Out = Record<string, unknown> & { lijsten: Row[]; kandidaten: Row[]; rijen: Row[]; gemeenten: Row[]; stembureaus: Row[]; verkiezingen: Row[]; toelichting: string[] };

function open(): TestSession {
  session ??= testSession({ route, clock: "test" });
  return session;
}

function decode(tool: ToolDef, input: unknown): never {
  return Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
}

function call(tool: ToolDef, input: unknown): Promise<Out> {
  return open().run(drive(tool.handler(decode(tool, input)) as Effect.Effect<Out, never, never>));
}

async function fails(tool: ToolDef, input: unknown): Promise<string> {
  const error = await open().run(drive(Effect.flip(tool.handler(decode(tool, input))) as unknown as Effect.Effect<{ message: string; hint?: string }, never, never>));
  return `${error.message} ${error.hint ?? ""}`;
}

function paths(): string[] {
  return open().world.calls.map((c) => new URL(c.url).pathname);
}

describe("kiesraad source", () => {
  test("id, licence, five read-only tools", () => {
    expect(source.id).toBe("kiesraad");
    expect(source.licence).toBe("CC0 (name Kiesraad)");
    expect(source.tools.map((t) => t.name)).toEqual(["kiesraad_elections", "kiesraad_results", "kiesraad_trend", "kiesraad_municipalities", "kiesraad_polling_stations"]);
    for (const t of source.tools) expect(t.readOnly).toBe(true);
  });

  test("every tool that reaches the network has the 180 s deadline", () => {
    expect(source.tools.filter((t) => t.deadlineSeconds === 180).map((t) => t.name)).toEqual(source.tools.slice(1).map((t) => t.name));
  });

  test("documented examples decode", () => {
    decode(electionsTool, { soort: "GR", van: 2018, herindeling: false });
    decode(resultsTool, { verkiezing: "TK2025", gemeente: "Enschede", kandidaten: "D66" });
    decode(trendTool, { gemeente: "GM0153", partijen: ["VVD", "PvdA"], van: 2002 });
    decode(municipalitiesTool, { verkiezing: "PS2023", partij: "BBB", provincie: "Overijssel", volgorde: "laag" });
    decode(stationsTool, { gemeente: "Enschede", partij: "VVD", minStemmen: 0 });
  });

  test("the cache lives longer for an older election", () => {
    const now = Date.parse("2026-12-22T00:00:00Z");
    expect([ttlSeconds("2026-12-01", now), ttlSeconds("2026-03-18", now), ttlSeconds("2025-10-29", now)]).toEqual([3_600, 86_400, 2_592_000]);
  });
});

describe("kiesraad_elections", () => {
  test("newest first, filtered, without any request", async () => {
    const out = await call(electionsTool, { soort: "TK", max: 3 });
    expect(out.verkiezingen.map((e) => e.code)).toEqual(["TK20251029", "TK20231122", "TK20210317"]);
    expect(paths()).toEqual([]);
  });
});

describe("kiesraad_results", () => {
  test("Nederland: turnout, lists with seats, code, page and credit", async () => {
    const out = await call(resultsTool, { verkiezing: "TK2025" });
    expect(out).toMatchObject({ verkiezing: "TK20251029", datum: "2025-10-29", gebied: { type: "land", naam: "Nederland" }, url: "https://www.verkiezingsuitslagen.nl/verkiezingen/detail/TK20251029", bron: "Kiesraad, CC0" });
    expect(out.opkomst).toMatchObject({ opkomstPct: 78.3, geldig: 10571990 });
    // the fixture holds six of the lists, and shares are of the lists
    expect(out.lijsten[0]).toEqual({ lijst: "D66", stemmen: 1790634, procent: 23.39, zetels: 26 });
  });

  test("a gemeente: found in the export, turnout from its region page; 'Den Haag' is 's-Gravenhage", async () => {
    const out = await call(resultsTool, { verkiezing: "TK2025", gemeente: "Enschede" });
    expect(out.gebied).toEqual({ type: "gemeente", naam: "Enschede", code: "GM0153" });
    expect(paths()).toContain("/verkiezingen/detailJson/TK20251029/745688");
    expect(await fails(resultsTool, { verkiezing: "TK2025", gemeente: "Bergen" })).toContain("GM0373");
    expect(await fails(resultsTool, { verkiezing: "TK2025", gemeente: "Nergenshuizen" })).toContain("Nergenshuizen");
  });

  test("candidates: name, votes, elected, nothing else", async () => {
    const out = await call(resultsTool, { verkiezing: "TK2025", kandidaten: "D66", max: 2 });
    expect(out.kandidaten).toHaveLength(2);
    expect(Object.keys(out.kandidaten[0] as Row)).toEqual(["naam", "stemmen", "procent", "gekozen"]);
    expect(out.kandidaten[0]).toMatchObject({ stemmen: 1209849, gekozen: true });
  });

  test("two areas at once is a usage error, before any request", async () => {
    expect(await fails(resultsTool, { gemeente: "Enschede", provincie: "Overijssel" })).not.toBe("");
    expect(paths()).toEqual([]);
  });

  test("warm: the same question costs no request", async () => {
    await call(resultsTool, { verkiezing: "TK2025" });
    const cold = paths().length;
    await call(resultsTool, { verkiezing: "TK2025" });
    expect(paths()).toHaveLength(cold);
  });
});

describe("kiesraad_trend", () => {
  test("a party over two elections in a gemeente, the joint list named", async () => {
    const out = await call(trendTool, { gemeente: "Enschede", partijen: ["PvdA"], van: 2023 });
    expect(out.rijen.map((r) => [r.verkiezing, r.lijst])).toEqual([
      ["TK20231122", "GROENLINKS / Partij van de Arbeid (PvdA)"],
      ["TK20251029", "GROENLINKS / Partij van de Arbeid (PvdA)"],
    ]);
  });
});

describe("gemeente seats", () => {
  test("only a gemeenteraad has seats per gemeente: elsewhere the export repeats the total on every row", async () => {
    const csv = "Gemeente;Code;AmsterdamseCode;Partij;AantalStemmen;AantalZetels;\nEnschede;G0153;10364;VVD;14009;31;\n";
    session = testSession({ route: (u, c) => (u.pathname.endsWith("/gemeenten") ? new Response(csv) : route(u, c)), clock: "test" });
    const out = await call(trendTool, { gemeente: "Enschede", partijen: ["VVD"], van: 2025 });
    expect(out.rijen[0]).toMatchObject({ stemmen: 14009, zetels: null });
  });
});

describe("kiesraad_municipalities", () => {
  test("a party's share per gemeente, both ways, with GM codes", async () => {
    const high = await call(municipalitiesTool, { verkiezing: "TK2025", partij: "VVD", top: 2 });
    const low = await call(municipalitiesTool, { verkiezing: "TK2025", partij: "VVD", top: 2, volgorde: "laag" });
    expect(high.gemeenten).toHaveLength(2);
    expect(String(high.gemeenten[0]?.code)).toMatch(/^GM\d{4}$/);
    expect(Number(high.gemeenten[0]?.procent)).toBeGreaterThan(Number(low.gemeenten[0]?.procent));
    expect(low.gemeenten[0]?.gemeente).toBe("Urk");
  });

  test("without a party: biggest list and turnout, sorted on turnout", async () => {
    const out = await call(municipalitiesTool, { verkiezing: "TK2025", top: 1 });
    expect(out.gemeenten[0]).toMatchObject({ gemeente: "Urk", opkomstPct: 89 });
  });

  test("counts the gemeenten per biggest list over all of them, not only the rows shown", async () => {
    const all = await call(municipalitiesTool, { verkiezing: "TK2025", top: 400 });
    const one = await call(municipalitiesTool, { verkiezing: "TK2025", top: 1 });
    expect(one.grootsteLijsten).toEqual(all.grootsteLijsten);
    const counted = new Map<string, number>((one.grootsteLijsten as any[]).map((c: any) => [c.lijst, c.gemeenten]));
    expect([...counted.values()].reduce<number>((a, b) => a + b, 0)).toBe(all.aantalGemeenten as number);
    for (const [lijst, n] of counted) expect(all.gemeenten.filter((g: any) => g.grootste === lijst)).toHaveLength(n);
  });

  test("grootste keeps the gemeenten where that party is the biggest", async () => {
    const out = await call(municipalitiesTool, { verkiezing: "TK2025", grootste: "PVV", top: 400 });
    const n: number = (out.grootsteLijsten as any[]).find((c) => c.lijst.startsWith("PVV")).gemeenten;
    expect(out.gemeenten).toHaveLength(n);
    expect(out.gemeenten.every((g: any) => g.grootste.startsWith("PVV"))).toBe(true);
    const ranked = await call(municipalitiesTool, { verkiezing: "TK2025", grootste: "PVV", partij: "VVD", top: 400 });
    expect(new Set(ranked.gemeenten.map((g: any) => g.code))).toEqual(new Set(out.gemeenten.map((g: any) => g.code)));
    expect(ranked.toelichting.join(" ")).toContain("biggest");
  });
});

describe("kiesraad_polling_stations", () => {
  test("stations with a column per list, biggest first, from one download", async () => {
    const out = await call(stationsTool, { gemeente: "Enschede" });
    expect(out.aantalStembureaus).toBe(3);
    expect(out.stembureaus[0]).toMatchObject({ stembureau: "SB1", naam: "Stadhuis", postcode: "7511AA", stemmen: 500, D66: 300, VVD: 100 });
    await call(stationsTool, { gemeente: "Enschede", zoek: "liduina" });
    expect(paths().filter((p) => p.endsWith(".zip"))).toHaveLength(1);
  });

  test("ranked by a party's share, small stations left out", async () => {
    const out = await call(stationsTool, { gemeente: "Enschede", partij: "VVD" });
    expect(out.stembureaus.map((s) => [s.stembureau, s.procent])).toEqual([["SB2", 40], ["SB1", 20]]);
  });

  test("a gemeente the file leaves out is named as such, not as unknown", async () => {
    const message = await fails(stationsTool, { gemeente: "Urk" });
    expect(message).toContain("does not contain Urk (GM0184)");
    expect(message).toContain("kiesraad_results");
  });

  test("an election without a file says which have one, without a download", async () => {
    expect(await fails(stationsTool, { gemeente: "Enschede", verkiezing: "EP2024" })).toContain("TK20251029");
    expect(paths()).toEqual([]);
  });
});

describe("upstream failures", () => {
  function viaMcp(r: Route, name: string, input: Record<string, unknown>) {
    return runDriven(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
        return yield* client.callTool({ name, arguments: input });
      }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 })),
      { route: r },
    );
  }

  test.each(["kiesraad_results", "kiesraad_trend", "kiesraad_municipalities", "kiesraad_polling_stations"])("%s: an upstream 500 is an isError result", async (name) => {
    const result = await viaMcp(() => json({}, 500), name, name === "kiesraad_polling_stations" ? { gemeente: "Enschede" } : {});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("kiesraad");
  });

  test("an HTML page instead of the export is refused", async () => {
    const result = await viaMcp(() => new Response("<html></html>"), "kiesraad_municipalities", { partij: "VVD" });
    expect(result.isError).toBe(true);
  });

  test("down after the TTL: the stored result answers", async () => {
    let down = false;
    const tool = resultsTool.handler(decode(resultsTool, { verkiezing: "TK2025" })) as Effect.Effect<Out, never, never>;
    const [fresh, stale] = await runDriven(
      Effect.gen(function* () {
        const a = yield* tool;
        down = true;
        yield* TestClock.adjust("31 days");
        return [a, yield* tool] as const;
      }),
      { route: (u, c) => (down ? json({}, 500) : route(u, c)) },
    );
    expect(stale).toEqual(fresh);
  });
});
