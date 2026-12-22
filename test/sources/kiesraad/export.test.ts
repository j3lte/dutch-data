/** The per-gemeente export: what is a gemeente, which rows are added, and what is not cached. */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import type { ToolDef } from "../../../src/core/tool.ts";
import { parseCsv } from "../../../src/sources/kiesraad/client.ts";
import { municipalitiesTool, stationsTool, trendTool } from "../../../src/sources/kiesraad/tools.ts";
import { drive, testSession, type Route, type TestSession } from "../../support/effect.ts";
import { route } from "./fake.ts";

const HEAD = "﻿Gemeente;Code;AmsterdamseCode;Partij;AantalStemmen;AantalZetels;";

function csv(...rows: string[]): string {
  return [HEAD, ...rows].join("\n");
}

let session: TestSession | undefined;

afterEach(async () => {
  await session?.dispose();
  session = undefined;
});

function open(r: Route): TestSession {
  session = testSession({ route: r, clock: "test" });
  return session;
}

function run(tool: ToolDef, input: unknown): Effect.Effect<any, any, never> {
  return tool.handler(Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never) as Effect.Effect<any, any, never>;
}

function exports(body: string): Route {
  return (u, c) => (u.pathname.endsWith("/gemeenten") ? new Response(body) : route(u, c));
}

describe("parseCsv", () => {
  const twice = csv("Aa;G0001;1;Blanco;719;;", "Aa;G0001;1;Blanco;719;;", "Aa;G0001;1;Blanco;5;;");

  test("a row written twice counts once", () => {
    expect(parseCsv(twice)[0]?.lijsten.map((l) => l.stemmen)).toEqual([719, 5]);
  });

  test("a gemeente in two waterschappen has a list's votes added", () => {
    expect(parseCsv(twice, true)[0]?.lijsten.map((l) => l.stemmen)).toEqual([1443]);
  });
});

describe("postal votes (codes from 9000)", () => {
  const body = csv("NBSB;G9010;;VVD;90;;", "NBSB;G9010;;D66;10;;", "Aa;G0001;1;VVD;40;;", "Aa;G0001;1;D66;60;;");

  test("are no gemeente: not ranked, not counted, their votes named in a note", async () => {
    const s = open(exports(body));
    const out = await s.run(drive(run(municipalitiesTool, { verkiezing: "TK2025", partij: "VVD" })));
    expect(out.gemeenten.map((g: any) => g.gemeente)).toEqual(["Aa"]);
    expect(out.aantalGemeenten).toBe(1);
    expect(out.toelichting.join(" ")).toContain("NBSB");
    expect(out.toelichting.join(" ")).toContain("90");
  });

  test("are not found by name", async () => {
    const s = open(exports(body));
    const error = await s.run(drive(Effect.flip(run(trendTool, { gemeente: "NBSB", van: 2025 }))));
    expect(error.message).toContain("NBSB");
  });
});

describe("an election the site does not have", () => {
  const nothing: Route = () => new Response("", { status: 500 });

  test.each([
    [municipalitiesTool, { verkiezing: "TK20270317", partij: "VVD" }],
    [stationsTool, { gemeente: "Enschede", verkiezing: "TK20270317" }],
  ])("is one request and says so", async (tool, input) => {
    const s = open(nothing);
    const error = await s.run(drive(Effect.flip(run(tool, input))));
    expect(error._tag).toBe("ToolInputError");
    expect(error.message).toContain("TK20270317");
    expect(s.world.calls).toHaveLength(1);
  });
});

describe("an export without rows", () => {
  test("of an election that has votes is a failure, asked again next time", async () => {
    const s = open(exports(HEAD));
    const error = await s.run(drive(Effect.flip(run(municipalitiesTool, { verkiezing: "TK2025", partij: "VVD" }))));
    expect(error._tag).toBe("UpstreamError");
    expect(error.message).toContain("no rows");
    await s.run(drive(Effect.flip(run(municipalitiesTool, { verkiezing: "TK2025", partij: "VVD" }))));
    expect(s.world.calls).toHaveLength(2);
  });
});
