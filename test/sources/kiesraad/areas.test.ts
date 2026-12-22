/** Elections per openbaar lichaam and the Eerste Kamer, shares, and the hints around them. */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { ToolDef } from "../../../src/core/tool.ts";
import { electionsTool, municipalitiesTool, resultsTool, trendTool } from "../../../src/sources/kiesraad/tools.ts";
import { json, testSession, type Route, type TestSession } from "../../support/effect.ts";
import { route } from "./fake.ts";

let session: TestSession | undefined;

afterEach(async () => {
  await session?.dispose();
  session = undefined;
});

interface Detail {
  Stemregio: { Naam: string; StemregioId: number; AantalGeldigeStemmen: string; Partij: Record<string, unknown>[] };
}

function fixture(code: string): Detail {
  return JSON.parse(readFileSync(join(import.meta.dir, `../../fixtures/kiesraad/${code.toLowerCase()}.json`), "utf8")) as Detail;
}

const HEAD = "Gemeente;Code;AmsterdamseCode;Partij;AantalStemmen;AantalZetels;";

function csv(...rows: string[]): Response {
  return new Response([HEAD, ...rows].join("\n"));
}

/** The fixture of the election asked for; every region below it answers as itself. */
const byElection: Route = (url, call) => {
  const hit = /detailJson\/((?:ER|KC|EK)\d{8})(?:\/(\d+))?$/.exec(url.pathname);
  if (!hit) return route(url, call);
  const alike: Record<string, string> = { EK20150526: "EK20110523", EK20190527: "EK20230530" };
  const detail = fixture(alike[hit[1] as string] ?? (hit[1] as string));
  if (hit[2] !== undefined) detail.Stemregio.StemregioId = Number(hit[2]);
  if (hit[2] === "745605") detail.Stemregio.Naam = "Saba";
  return json(detail);
};

function call(tool: ToolDef, input: unknown, r: Route = byElection): Promise<any> {
  session ??= testSession({ route: r });
  const decoded = Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
  return session.run(tool.handler(decoded) as Effect.Effect<unknown, never, never>);
}

async function fails(tool: ToolDef, input: unknown, r: Route = byElection): Promise<string> {
  session ??= testSession({ route: r });
  const decoded = Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
  const error = await session.run(Effect.flip(tool.handler(decoded)) as unknown as Effect.Effect<{ message: string; hint?: string }, never, never>);
  return `${error.message} ${error.hint ?? ""}`;
}

describe("ER and KC", () => {
  test.each(["ER2023", "KC2023"])("%s without a region is the root's body, by name, never Nederland", async (verkiezing) => {
    const out = await call(resultsTool, { verkiezing });
    expect(out.gebied).toEqual({ type: "openbaar lichaam", naam: "Bonaire" });
    const notes = out.toelichting.join(" ");
    expect(notes).toContain("Sint Eustatius");
    expect(notes).toContain("Saba");
    expect(JSON.stringify(out)).not.toContain("Nederland");
  });

  test("the voters abroad are no openbaar lichaam", async () => {
    const out = await call(resultsTool, { verkiezing: "KC2023", openbaarLichaam: "Niet-ingezetenen" });
    expect(out.gebied).toEqual({ type: "niet-ingezetenen", naam: "Niet-ingezetenen" });
  });

  test("a body asked as gemeente is still an openbaar lichaam", async () => {
    const bodies: Route = (url, c) => (url.pathname.endsWith("/gemeenten") ? csv() : byElection(url, c));
    const out = await call(resultsTool, { verkiezing: "KC2023", gemeente: "Saba" }, bodies);
    expect(out.gebied).toEqual({ type: "openbaar lichaam", naam: "Saba" });
  });

  test("a trend needs the openbaar lichaam, and says which there are", async () => {
    const message = await fails(trendTool, { soort: "ER" });
    expect(message).toContain("openbaarLichaam");
    expect(message).toContain("Saba");
  });

  test("a trend of one openbaar lichaam", async () => {
    const out = await call(trendTool, { soort: "ER", openbaarLichaam: "Saba", van: 2023 });
    expect(out.gebied).toEqual({ type: "openbaar lichaam", naam: "Saba" });
  });

  test("the list of elections gives no turnout that results would contradict", async () => {
    const out = await call(electionsTool, { soort: "ER" });
    expect(out.verkiezingen.map((e: any) => e.opkomstPct)).toEqual(out.verkiezingen.map(() => null));
    expect(out.toelichting.join(" ")).toContain("openbaar lichaam");
  });

  test("the hint for gemeenten names openbaarLichaam for ER, provincie for EK", async () => {
    expect(await fails(municipalitiesTool, { verkiezing: "ER2023" })).toContain("openbaarLichaam");
    expect(await fails(municipalitiesTool, { verkiezing: "EK2023" })).toContain("provincie");
  });
});

describe("Eerste Kamer", () => {
  test("cast and weighted votes apart, with a percentage for each", async () => {
    const out = await call(resultsTool, { verkiezing: "EK2023" });
    expect(out.lijsten[0]).toMatchObject({ lijst: "BBB", stemmen: 137, gewogen: 36976 });
    expect(out.toelichting.join(" ")).toContain("weighted");
  });

  test("already weighted figures are never given as votes cast", async () => {
    const out = await call(resultsTool, { verkiezing: "EK2007" });
    expect(out.lijsten[0]).toMatchObject({ lijst: "CDA", stemmen: null, procent: null, gewogen: 43501 });
    expect(out.toelichting.join(" ")).toContain("weighted");
    expect(out.toelichting.join(" ")).not.toContain("cast by Statenleden");
  });

  test("without weighted figures the note does not point to them", async () => {
    const out = await call(resultsTool, { verkiezing: "EK2011" });
    expect(out.lijsten[0]).toMatchObject({ stemmen: 111 });
    expect(out.lijsten[0]).not.toHaveProperty("gewogen");
    expect(out.toelichting.join(" ")).not.toContain("seats follow the weighted");
  });

  test("a trend keeps the two in their own columns", async () => {
    const out = await call(trendTool, { soort: "EK", partijen: ["VVD"], van: 2007, tot: 2023 });
    const rows = new Map(out.rijen.map((r: any) => [r.verkiezing, r]));
    expect(rows.get("EK20070529")).toMatchObject({ stemmen: null, gewogen: 31360 });
    expect(rows.get("EK20110523")).toMatchObject({ stemmen: 111, gewogen: null });
    expect(rows.get("EK20230530")).toMatchObject({ stemmen: 67, gewogen: 22194 });
    expect(out.toelichting.join(" ")).toContain("EK20070529");
  });
});

describe("shares", () => {
  /** The site's valid votes and the sum of its lists differ in some old elections. */
  const odd: Route = (url, call) => {
    if (!url.pathname.includes("detailJson")) return route(url, call);
    const detail = fixture("EK20110523");
    detail.Stemregio.AantalGeldigeStemmen = "200";
    detail.Stemregio.Partij = [
      { KandidatenlijstId: 1, Naam: "A", AantalStemmen: "75", HasKandidaten: false },
      { KandidatenlijstId: 2, Naam: "B", AantalStemmen: "25", HasKandidaten: false },
    ];
    return json(detail);
  };

  test("are of the lists, and say so where that is not the valid votes", async () => {
    const out = await call(resultsTool, { verkiezing: "TK1922" }, odd);
    expect(out.lijsten[0]).toMatchObject({ procent: 75 });
    expect(out.toelichting.join(" ")).toContain("100");
    expect(out.toelichting.join(" ")).toContain("200");
  });
});

describe("notes", () => {
  test("are about the list shown when candidates are asked", async () => {
    const out = await call(resultsTool, { verkiezing: "TK2025", kandidaten: "D66" });
    expect(JSON.stringify(out.toelichting ?? [])).not.toContain("joint list");
  });

  test("no votes counted in a region", async () => {
    const zero: Route = (url, c) => (url.pathname.endsWith("/gemeenten") ? csv("Aa;G0001;1;VVD;0;;", "Aa;G0001;1;D66;0;;") : json(fixture("EK20110523")));
    const out = await call(resultsTool, { verkiezing: "WS2023", gemeente: "Aa" }, zero);
    expect(out.toelichting.join(" ")).toContain("No votes were counted");
  });

  test("turnout above 100% is explained", async () => {
    const chart: Route = (url, c) =>
      url.pathname.endsWith("ChartUitslagDataJson") ? json({ UitslagPerRegio: [{ StemregioId: 1, RegioCode: "G0153", RegioNaam: "Enschede", OpkomstPercentage: 133 }] }) : route(url, c);
    const out = await call(municipalitiesTool, { verkiezing: "TK2025" }, chart);
    expect(out.toelichting.join(" ")).toContain("above 100%");
  });
});

describe("a gemeente that is not in this election", () => {
  const exports: Route = (url, c) => {
    if (url.pathname.includes("GR20260318") && url.pathname.endsWith("/gemeenten")) return csv("Groningen;G0014;1;VVD;10;1;", "Voorne aan Zee;G1992;2;VVD;10;1;");
    if (url.pathname.endsWith("/gemeenten")) return csv("Beuningen;G0209;3;VVD;10;1;");
    return url.pathname.includes("detailJson") ? json(fixture("EK20110523")) : route(url, c);
  };

  test.each([
    ["GR2018", "Groningen", "GR20181121"],
    ["GR2022", "Voorne aan Zee", "GR20221123"],
  ])("%s %s points to its own election", async (verkiezing, gemeente, own) => {
    const message = await fails(resultsTool, { verkiezing, gemeente }, exports);
    expect(message).toContain(own);
    expect(message).not.toContain("Did you mean");
  });
});

describe("a former gemeente of the same name", () => {
  const exports: Route = (url, c) => {
    if (!url.pathname.endsWith("/gemeenten")) return route(url, c);
    return csv(url.pathname.includes("TK20251029") ? "Sluis;G1714;2;VVD;10;;" : "Sluis-Aardenburg;G1698;1;VVD;10;;");
  };

  test("is named in a trend, not joined", async () => {
    const out = await call(trendTool, { gemeente: "Sluis", partijen: ["VVD"], van: 2023 }, exports);
    expect(out.rijen).toHaveLength(1);
    expect(out.ontbreekt).toEqual(["TK20231122"]);
    expect(out.toelichting.join(" ")).toContain("GM1698 (Sluis-Aardenburg)");
  });
});
