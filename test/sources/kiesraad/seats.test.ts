/** Seats belong to the body an election fills: a region page repeats them on the areas below. */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { resultsTool, trendTool } from "../../../src/sources/kiesraad/tools.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { drive, json, testSession, type Route, type TestSession } from "../../support/effect.ts";

let session: TestSession | undefined;

afterEach(async () => {
  await session?.dispose();
  session = undefined;
});

interface Detail {
  Stemregio: { Naam: string; StemregioId: number; Partij: Record<string, unknown>[] };
  Regios: unknown;
}

const HEAD = "Gemeente;Code;AmsterdamseCode;Partij;AantalStemmen;AantalZetels;";

/** Every region page carries the same 30 seats, as the site does. */
const seated: Route = (url) => {
  if (url.pathname.endsWith("/gemeenten")) return new Response([HEAD, "Enschede;G0153;3;PvdA;10;30;"].join("\n"));
  if (url.pathname.includes("ChartUitslagDataJson")) return json({ UitslagPerRegio: [{ StemregioId: 3, RegioCode: "G0153", RegioNaam: "Enschede" }] });
  const detail = JSON.parse(readFileSync(join(import.meta.dir, "../../fixtures/kiesraad/er20230315.json"), "utf8")) as Detail;
  const id = /detailJson\/[^/]+\/(\d+)$/.exec(url.pathname)?.[1];
  const names: Record<string, string> = { "1": "Overijssel", "2": "Vechtstromen", "3": "Enschede", "4": "Saba" };
  if (id !== undefined) Object.assign(detail.Stemregio, { StemregioId: Number(id), Naam: names[id] });
  detail.Stemregio.Partij = [{ KandidatenlijstId: 1, Naam: "PvdA", AantalStemmen: "10", AantalZetels: "30", HasKandidaten: false }];
  const group = (Name: string, id: number) => ({ Name, Options: [{ Id: id, Value: names[String(id)] }] });
  detail.Regios = { Regios: [group("Provincie", 1), group("Waterschap", 2), group("Gemeente", 3), group("Openbaarlichaam", 4)] };
  return json(detail);
};

function call(tool: ToolDef, input: unknown): Promise<any> {
  session ??= testSession({ route: seated, clock: "test" });
  const decoded = Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
  return session.run(drive(tool.handler(decoded) as Effect.Effect<unknown, never, never>));
}

async function seats(input: unknown): Promise<unknown> {
  return (await call(resultsTool, input)).lijsten[0].zetels;
}

describe("seats of a region page", () => {
  test.each([
    { verkiezing: "TK2010" },
    { verkiezing: "EK2023" },
    { verkiezing: "EP2024" },
    { verkiezing: "GR2022" },
    { verkiezing: "PS2003" },
    { verkiezing: "PS2003", provincie: "Overijssel" },
    { verkiezing: "GR2022", gemeente: "Enschede" },
    { verkiezing: "WS2023", waterschap: "Vechtstromen" },
    { verkiezing: "ER2023" },
    { verkiezing: "ER2023", openbaarLichaam: "Saba" },
    { verkiezing: "KC2023", openbaarLichaam: "Saba" },
  ])("stay where the area is the body elected: %o", async (input) => {
    expect(await seats(input)).toBe(30);
  });

  test.each([
    { verkiezing: "TK2010", gemeente: "Enschede" },
    { verkiezing: "TK2010", provincie: "Overijssel" },
    { verkiezing: "TK2010", openbaarLichaam: "Saba" },
    { verkiezing: "EK2023", provincie: "Overijssel" },
    { verkiezing: "EP2024", gemeente: "Enschede" },
    { verkiezing: "PS2003", gemeente: "Enschede" },
    { verkiezing: "GR2022", provincie: "Overijssel" },
    { verkiezing: "WS2023", waterschap: "Vechtstromen", gemeente: "Enschede" },
  ])("are null everywhere else: %o", async (input) => {
    expect(await seats(input)).toBeNull();
  });

  test("a trend of a provincie under Tweede Kamer elections has none either", async () => {
    const out = await call(trendTool, { soort: "TK", provincie: "Overijssel", van: 2023 });
    expect(out.rijen.map((r: any) => r.zetels)).toEqual(out.rijen.map(() => null));
  });
});
