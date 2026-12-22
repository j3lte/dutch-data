/** Which list is the biggest where: numbered lists, ties, joint lists and names nobody has. */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { municipalitiesTool } from "../../../src/sources/kiesraad/tools.ts";
import { drive, json, testSession, type Route, type TestSession } from "../../support/effect.ts";

let session: TestSession | undefined;

afterEach(async () => {
  await session?.dispose();
  session = undefined;
});

const HEAD = "Gemeente;Code;AmsterdamseCode;Partij;AantalStemmen;AantalZetels;";

const code = (i: number): string => String(i + 1).padStart(4, "0");

/** An export of `name: [list, votes]` per gemeente; the chart names the same gemeenten. */
function exported(gemeenten: Record<string, [string, number][]>): Route {
  const names = Object.keys(gemeenten);
  const csv = names.flatMap((g, i) => (gemeenten[g] as [string, number][]).map(([list, n]) => `${g};G${code(i)};${i + 1};${list};${n};;`));
  return (url) => {
    if (url.pathname.endsWith("/gemeenten")) return new Response([HEAD, ...csv].join("\n"));
    if (url.pathname.includes("Chart")) return json({ UitslagPerRegio: names.map((g, i) => ({ StemregioId: i + 1, RegioCode: `G${code(i)}`, RegioNaam: g })) });
    return json(JSON.parse(readFileSync(join(import.meta.dir, "../../fixtures/kiesraad/er20230315.json"), "utf8")));
  };
}

const OLD = exported({
  Aa: [["CHU 1", 40], ["CHU 2", 35], ["SDAP", 50]],
  Bb: [["SDAP", 30], ["ARP", 30], ["KVP", 10]],
});

function call(input: unknown, route: Route = OLD): Promise<any> {
  session ??= testSession({ route, clock: "test" });
  const decoded = Schema.decodeUnknownSync(municipalitiesTool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
  const handled = municipalitiesTool.handler(decoded) as unknown as Effect.Effect<any, { message: string }, never>;
  return session.run(drive(Effect.match(handled, { onFailure: (e) => ({ error: e.message }), onSuccess: (x) => x })));
}

const notes = (out: any): string => (out.toelichting ?? []).join(" ");
const winners = (out: any) => out.gemeenten.map((g: any) => [g.gemeente, g.grootste]);

describe("grootste with a name no list has", () => {
  test("fails as partij does, also next to a partij", async () => {
    expect((await call({ verkiezing: "TK1929", grootste: "xyzzy" })).error).toBe('no list "xyzzy" in TK19290703');
    expect((await call({ verkiezing: "TK1929", grootste: "xyzzy", partij: "SDAP" })).error).toBe('no list "xyzzy" in TK19290703');
  });

  test("a list that is nowhere the biggest is an empty answer, and partij is still checked", async () => {
    const none = await call({ verkiezing: "TK1929", grootste: "KVP" });
    expect(none.gemeenten).toEqual([]);
    expect(notes(none)).toContain('0 gemeenten where "KVP"');
    expect((await call({ verkiezing: "TK1929", grootste: "KVP", partij: "xyzzy" })).error).toBe('no list "xyzzy" in TK19290703');
    expect((await call({ verkiezing: "TK1929", grootste: "KVP", partij: "SDAP" })).gemeenten).toEqual([]);
  });
});

describe("the biggest list of a gemeente", () => {
  test("numbered lists are added first", async () => {
    const out = await call({ verkiezing: "TK1929" });
    expect(winners(out)).toContainEqual(["Aa", "CHU"]);
    expect(out.gemeenten.find((g: any) => g.gemeente === "Aa").procent).toBe(60);
    expect(notes(out)).toContain('"CHU 1", "CHU 2" are numbered lists of one party');
    expect((await call({ verkiezing: "TK1929", grootste: "CHU 1" })).gemeenten).toHaveLength(1);
  });

  test("a tie is named, counts for both and is found by either", async () => {
    const all = await call({ verkiezing: "TK1929" });
    expect(notes(all)).toContain('Bb: "SDAP" and "ARP" have the same votes');
    expect(all.grootsteLijsten).toContainEqual({ lijst: "ARP", gemeenten: 1 });
    expect(winners(await call({ verkiezing: "TK1929", grootste: "ARP" }))).toEqual([["Bb", "ARP"]]);
    expect(winners(await call({ verkiezing: "TK1929", grootste: "SDAP" }))).toEqual([["Bb", "SDAP"]]);
  });
});

describe("what grootste and grootsteLijsten count", () => {
  test("a joint list that was kept is named", async () => {
    const route = exported({ Aa: [["GROENLINKS / Partij van de Arbeid (PvdA)", 5], ["VVD", 1]] });
    const out = await call({ verkiezing: "GR2022", grootste: "PvdA" }, route);
    expect(notes(out)).toContain("joint list");
  });

  test("says that the count is per name on the ballot", async () => {
    expect(notes(await call({ verkiezing: "TK1929" }))).toContain("per list name as on the ballot");
  });

  test("'more lists' leaves out the one added for grootste", async () => {
    // 12 lists are the biggest somewhere once, "Zet" last: 10 are shown and "Zet" is added
    const names = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "Zet"];
    const route = exported(Object.fromEntries(names.map((name, i): [string, [string, number][]] => [`Gem${i}`, [[name, 5]]])));
    const out = await call({ verkiezing: "GR2022", grootste: "Zet" }, route);
    expect(out.grootsteLijsten).toHaveLength(11);
    expect(notes(out)).toContain("1 more list");
  });
});
