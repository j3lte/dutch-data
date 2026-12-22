/** Old elections, both routes of one result, and what the hints and notes say. */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { ToolDef } from "../../../src/core/tool.ts";
import { elections as electionList } from "../../../src/sources/kiesraad/list.ts";
import { resolveElection } from "../../../src/sources/kiesraad/elections.ts";
import { listNotes } from "../../../src/sources/kiesraad/shape.ts";
import { municipalitiesTool, resultsTool, stationsTool, trendTool } from "../../../src/sources/kiesraad/tools.ts";
import { drive, json, testSession, type Route, type TestSession } from "../../support/effect.ts";
import { makeZip } from "../tk/tk-helpers.ts";
import { route } from "./fake.ts";

let session: TestSession | undefined;

afterEach(async () => {
  await session?.dispose();
  session = undefined;
});

function run(tool: ToolDef, input: unknown, r: Route): Promise<any> {
  session ??= testSession({ route: r, clock: "test" });
  const decoded = Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
  return session.run(drive(tool.handler(decoded) as Effect.Effect<unknown, never, never>));
}

async function fails(tool: ToolDef, input: unknown, r: Route): Promise<string> {
  session ??= testSession({ route: r, clock: "test" });
  const decoded = Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
  const error = await session.run(drive(Effect.flip(tool.handler(decoded)) as unknown as Effect.Effect<{ message: string; hint?: string }, never, never>));
  return `${error.message} ${error.hint ?? ""}`;
}

const HEAD = "Gemeente;Code;AmsterdamseCode;Partij;AantalStemmen;AantalZetels;";

/** The export of each election code; every other request as in fake.ts. */
function exports(byCode: Record<string, readonly string[]>, rest: Route = route): Route {
  return (url, call) => {
    const code = /verkiezing\/(\w+)\/gemeenten$/.exec(url.pathname)?.[1];
    if (code === undefined) return rest(url, call);
    return new Response([HEAD, ...(byCode[code] ?? byCode["*"] ?? [])].join("\n"));
  };
}

interface Detail {
  Stemregio: { Naam: string; StemregioId: number; Partij: Record<string, unknown>[] | null };
  Regios: { Regios: { Name: string; Options: { Id: number; Value: string }[] }[] };
}

function fixture(name: string): Detail {
  return JSON.parse(readFileSync(join(import.meta.dir, `../../fixtures/kiesraad/${name}.json`), "utf8")) as Detail;
}

function party(naam: string, stemmen: string): Record<string, unknown> {
  return { KandidatenlijstId: 1, Naam: naam, AantalStemmen: stemmen, AantalZetels: null, HasKandidaten: false };
}

function lists(...rows: string[]): string[] {
  return rows.map((r) => `Enschede;G0153;10364;${r};;`);
}

describe("a row the databank writes twice", () => {
  const detail = fixture("tk2025-region");
  detail.Stemregio.Naam = "Enschede";
  detail.Stemregio.StemregioId = 745688;
  detail.Stemregio.Partij = [party("D66", "900"), party("Blanco lijst", "50"), party("Blanco lijst", "50")];
  const twice: Route = exports({ "*": lists("D66;900", "Blanco lijst;50", "Blanco lijst;50") }, (url, call) => (url.pathname.endsWith("/TK20251029/745688") ? json(detail) : route(url, call)));

  test("counts once by both routes, so the shares agree, with a note", async () => {
    const results = await run(resultsTool, { verkiezing: "TK2025", gemeente: "Enschede" }, twice);
    const trend = await run(trendTool, { gemeente: "Enschede", van: 2025 }, twice);
    const share = (rows: { lijst: string; procent: number }[]) => rows.map((r) => [r.lijst, r.procent]);
    expect(share(results.lijsten)).toEqual(share(trend.rijen));
    expect(results.lijsten).toHaveLength(2);
    for (const out of [results, trend]) expect(out.toelichting.join(" ")).toContain('"Blanco lijst" stands twice with 50 votes');
  });
});

describe("numbered lists", () => {
  const numbered = exports({ "*": lists("D66;600", "CHU 1;300", "CHU 2;100") });

  test("a trend adds them and says so", async () => {
    const out = await run(trendTool, { gemeente: "Enschede", van: 2025, partijen: ["CHU"] }, numbered);
    expect(out.rijen).toHaveLength(1);
    expect(out.rijen[0]).toMatchObject({ lijst: "CHU", stemmen: 400, procent: 40 });
    expect(out.toelichting.join(" ")).toContain('"CHU 1", "CHU 2"');
  });

  test("a ranking adds them and says so", async () => {
    const out = await run(municipalitiesTool, { verkiezing: "TK2025", partij: "CHU" }, numbered);
    expect(out.gemeenten).toEqual([expect.objectContaining({ lijst: "CHU", stemmen: 400, procent: 40 })]);
    expect(out.toelichting.join(" ")).toContain('"CHU 1", "CHU 2"');
  });
});

describe("hints", () => {
  test("Saba without a station file entry points to kiesraad_results, not to an argument this tool lacks", async () => {
    const zip = makeZip({ "TK2025_Stemmen_Per_Lijst_Per_Stembureau.csv": 'GemeenteCode;GemeenteNaam;Postcode;StembureauNaam;StembureauCode;PartijNaam;AantalStemmen\n153;Enschede;"";Stadhuis;SB1;D66;1' });
    const message = await fails(stationsTool, { gemeente: "Saba" }, (url, call) => (url.pathname.endsWith(".zip") ? new Response(zip) : route(url, call)));
    expect(message).toContain("not in the station file of TK20251029");
    expect(message).toContain("kiesraad_results");
    expect(message).not.toContain("give it as openbaarLichaam");
  });

  test("a trend of an openbaar lichaam asked as gemeente", async () => {
    const message = await fails(trendTool, { gemeente: "Bonaire", van: 2025 }, route);
    expect(message).toContain("give it as openbaarLichaam");
    expect(message).not.toContain("earlier van");
  });

  test("KC has no gemeenten", async () => {
    expect(electionList({ soort: "KC", max: 1 }).verkiezingen[0]?.gemeenten).toBe(false);
    expect(await fails(municipalitiesTool, { verkiezing: "KC2023" }, route)).toContain("openbaarLichaam");
    expect(await fails(resultsTool, { verkiezing: "KC2023", gemeente: "Saba" }, route)).toContain("openbaarLichaam");
    expect(session?.world.calls).toHaveLength(0);
  });

  const ws = exports({ "*": lists("Water Natuurlijk;10") }, (url, call) => {
    if (!/detailJson\/WS\d+$/.test(url.pathname)) return route(url, call);
    const detail = fixture("tk2025");
    detail.Regios = { Regios: [{ Name: "Waterschap", Options: [{ Id: 1, Value: "Groot Salland" }] }] };
    return json(detail);
  });

  test.each([{ gemeente: "Almelo" }, { waterschap: "Vechtstromen" }])("WS2015 lacks Vechtstromen, not a merger: %o", async (region) => {
    const message = await fails(resultsTool, { verkiezing: "WS20150318", ...region }, ws);
    expect(message).toContain("Vechtstromen is missing");
    expect(message).not.toContain("merged");
  });

  test("the two waterschappen note only where rows were added", async () => {
    const one = await run(resultsTool, { verkiezing: "WS2023", gemeente: "Enschede" }, ws);
    expect(one.toelichting.join(" ")).not.toContain("two waterschappen");
    await session?.dispose();
    session = undefined;
    const both = await run(resultsTool, { verkiezing: "WS2023", gemeente: "Enschede" }, exports({ "*": lists("Water Natuurlijk;10", "Water Natuurlijk;20") }, ws));
    expect(both.toelichting.join(" ")).toContain("two waterschappen");
  });
});

describe("a joint query where both ran alone", () => {
  test("says so and names their own lists", async () => {
    const byYear = exports({ TK20210317: lists("GROENLINKS;10", "Partij van de Arbeid (P.v.d.A.);20"), "*": lists("GroenLinks-PvdA;30") });
    const out = await run(trendTool, { gemeente: "Enschede", van: 2021, partijen: ["GroenLinks-PvdA"] }, byYear);
    expect(out.geenLijst).toEqual([{ verkiezing: "TK20210317", partij: "GroenLinks-PvdA" }]);
    expect(out.toelichting.join(" ")).toContain('TK20210317: no list of GroenLinks-PvdA together; on their own: "GROENLINKS", "Partij van de Arbeid (P.v.d.A.)".');
  });
});

describe("a place that is missing from some elections", () => {
  test("an openbaar lichaam has no former gemeente", async () => {
    const er: Route = (url) => {
      const detail = fixture("er20230315");
      if (!url.pathname.includes("ER20230315")) {
        detail.Stemregio.Naam = "Sint Eustatius";
        detail.Regios = { Regios: [] };
      }
      return json(detail);
    };
    const out = await run(trendTool, { soort: "ER", openbaarLichaam: "Bonaire", van: 2015 }, er);
    expect(out.ontbreekt.length).toBeGreaterThan(0);
    expect(out.toelichting.join(" ")).not.toContain("former gemeente");
  });
});

describe("list notes", () => {
  const election = resolveElection("GR2022").election;

  test("one example per set of parties", () => {
    const [note] = listNotes(election, ["PvdA/GL", "GroenLinks-PvdA", "PvdA en GroenLinks", "VVD/D66"], { national: false });
    expect(note).toContain('"PvdA/GL" (GroenLinks + PvdA), "VVD/D66" (D66 + VVD) and 2 more');
  });

  test("zetels over all councils only when there are zetels", () => {
    expect(listNotes(election, [], { national: true, seats: true }).join()).toContain("zetels are over all councils");
    expect(listNotes(election, [], { national: true, seats: false })).toEqual([]);
  });
});
