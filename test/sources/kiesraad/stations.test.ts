/** Which files are tried, and the gemeenten the per-gemeente export leaves out. */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { resultsTool, stationsTool } from "../../../src/sources/kiesraad/tools.ts";
import { drive, testSession, type Route, type TestSession } from "../../support/effect.ts";
import { makeZip } from "../tk/tk-helpers.ts";
import { route } from "./fake.ts";

let session: TestSession | undefined;

afterEach(async () => {
  await session?.dispose();
  session = undefined;
});

function run(tool: typeof stationsTool | typeof resultsTool, input: unknown): Effect.Effect<any, any, never> {
  const decoded = Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
  return tool.handler(decoded) as Effect.Effect<any, any, never>;
}

function open(r: Route): TestSession {
  session = testSession({ route: r, clock: "test" });
  return session;
}

const HEAD = "GemeenteCode;GemeenteNaam;Postcode;StembureauNaam;StembureauCode;PartijNaam;AantalStemmen";

function zipped(...rows: string[]): Route {
  const zip = makeZip({ "TK2025_Stemmen_Per_Lijst_Per_Stembureau.csv": [HEAD, ...rows].join("\n") });
  return (u, c) => (u.pathname.endsWith(".zip") ? new Response(zip) : route(u, c));
}

describe("kiesraad_polling_stations", () => {
  test("an election the list has without a file is not tried", async () => {
    const s = open(route);
    const error = await s.run(drive(Effect.flip(run(stationsTool, { gemeente: "Enschede", verkiezing: "GR20221123" }))));
    expect(error._tag).toBe("ToolInputError");
    expect(s.world.calls).toHaveLength(0);
  });

  test("a ZIP without a per-station file means there is none", async () => {
    const zip = makeZip({ "osv.xml": "<x/>" });
    const s = open((u, c) => (u.pathname.endsWith(".zip") ? new Response(zip) : route(u, c)));
    const error = await s.run(drive(Effect.flip(run(stationsTool, { gemeente: "Enschede" }))));
    expect(error._tag).toBe("ToolInputError");
    expect(error.message).toContain("no polling-station file");
  });

  test("Bonaire is found in the file, though the gemeente export leaves it out", async () => {
    const s = open(zipped('9001;Bonaire;"";Pasanggrahan;SB1;D66;12'));
    const out = await s.run(drive(run(stationsTool, { gemeente: "Bonaire" })));
    expect(out.gemeente).toEqual({ naam: "Bonaire", code: "GM9001" });
    expect(out.aantalStembureaus).toBe(1);
  });

  test("Bonaire as a gemeente elsewhere points to openbaarLichaam", async () => {
    const s = open(route);
    const error = await s.run(drive(Effect.flip(run(resultsTool, { gemeente: "Bonaire", verkiezing: "TK2025" }))));
    expect(error.hint).toContain("openbaarLichaam");
  });

  test("a provincie given as gemeente points to provincie", async () => {
    const s = open(route);
    const error = await s.run(drive(Effect.flip(run(resultsTool, { gemeente: "Friesland", verkiezing: "TK2025" }))));
    expect(error.hint).toContain("provincie");
    expect(error.hint).not.toContain("Vlieland");
  });
});
