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
  const handled = municipalitiesTool.handler(decoded) as unknown as Effect.Effect<any, { message: string; hint?: string }, never>;
  return session.run(drive(Effect.match(handled, { onFailure: (e) => ({ error: e.message, hint: e.hint }), onSuccess: (x) => x })));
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

describe("numbered lists that stand alone", () => {
  const route = exported({
    Aa: [["CHU 1", 40], ["CHU 2", 35], ["SDAP", 50]],
    Bb: [["CHU 2", 60], ["SDAP", 30]],
    Cc: [["Samen 1", 9], ["VVD", 1]],
    Dd: [["Vrijheidsbond 1", 5], ["Vrijheidsbond 2", 4]],
    Ee: [["Vrijheidsbond 1", 5], ["Vrijheidsbond 3", 4]],
  });

  test("count under the party when more than one number ran in the election", async () => {
    const out = await call({ verkiezing: "TK1929", grootste: "CHU" }, route);
    expect(winners(out).sort()).toEqual([["Aa", "CHU"], ["Bb", "CHU"]]);
    expect(out.grootsteLijsten).toContainEqual({ lijst: "CHU", gemeenten: 2 });
    expect((await call({ verkiezing: "TK1929", grootste: "CHU 2" }, route)).gemeenten).toHaveLength(2);
  });

  test("are noted with all their numbers also when each stands alone", async () => {
    const alone = exported({ Aa: [["CHU 1", 40]], Bb: [["CHU 2", 60]] });
    expect(notes(await call({ verkiezing: "TK1929" }, alone))).toContain('"CHU 1", "CHU 2" are numbered lists of one party: added as "CHU".');
  });

  test("keep their name when it is the only number", async () => {
    expect(winners(await call({ verkiezing: "TK1929", grootste: "Samen 1" }, route))).toEqual([["Cc", "Samen 1"]]);
  });

  test("nameless lists with their ballot number are not one party", async () => {
    const blank = exported({ Aa: [["CDA", 50], ["Blanco lijst 8", 30], ["Blanco lijst 9", 25]], Bb: [["CDA", 5], ["Blanco lijst 8", 10]] });
    const out = await call({ verkiezing: "GR2018" }, blank);
    expect(winners(out)).toEqual([["Aa", "CDA"], ["Bb", "Blanco lijst 8"]]);
    expect(notes(out)).not.toContain("numbered lists");
  });

  test("one note per party with all its numbers", async () => {
    const all = (await call({ verkiezing: "TK1929" }, route)).toelichting.filter((n: string) => n.includes("numbered lists"));
    expect(all).toContain('"Vrijheidsbond 1", "Vrijheidsbond 2", "Vrijheidsbond 3" are numbered lists of one party: added as "Vrijheidsbond".');
    expect(all).toHaveLength(2);
  });

  test("partij next to grootste keeps the note on the winner's lists, once", async () => {
    const both = notes(await call({ verkiezing: "TK1929", grootste: "CHU", partij: "SDAP" }, route));
    expect(both.match(/added as "CHU"/g)).toHaveLength(1);
    const same = notes(await call({ verkiezing: "TK1929", grootste: "CHU", partij: "CHU" }, route));
    expect(same.match(/added as "CHU"/g)).toHaveLength(1);
  });
});

describe("wording, zero votes and long hints", () => {
  test("one gemeente", async () => {
    expect(notes(await call({ verkiezing: "TK1929", grootste: "CHU" }))).toContain('1 gemeente where "CHU"');
  });

  test("one more tie and a three-way tie", async () => {
    const tie: [string, number][] = [["SDAP", 3], ["ARP", 3], ["KVP", 3]];
    const route = exported(Object.fromEntries(Array.from({ length: 6 }, (_, i): [string, [string, number][]] => [`Gem${i}`, tie])));
    const out = notes(await call({ verkiezing: "TK1929" }, route));
    expect(out).toContain('Gem0: "SDAP", "ARP" and "KVP" have the same votes.');
    expect(out).toContain("1 more gemeente has a tie.");
  });

  test("a gemeente without a counted vote has no biggest list", async () => {
    const out = await call({ verkiezing: "TK1929" }, exported({ Aa: [["ARP", 0], ["SDAP", 0]] }));
    expect(out.gemeenten[0]).toMatchObject({ grootste: null, procent: null });
    expect(out.grootsteLijsten).toEqual([]);
    expect(notes(out)).not.toContain("same votes");
  });

  test("the hint names a part of the lists", async () => {
    const many = exported({ Aa: Array.from({ length: 60 }, (_, i): [string, number] => [`Lijst${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`, 60 - i]) });
    for (const input of [{ grootste: "xyzzy" }, { partij: "xyzzy" }]) {
      const out = await call({ verkiezing: "TK1929", ...input }, many);
      expect(out.hint).toContain("and 40 more");
      expect(out.hint.split("; ")).toHaveLength(21);
    }
  });
});

describe("a referendum", () => {
  const route: Route = (url) => {
    if (url.pathname.endsWith("/gemeenten")) return new Response(url.pathname.includes("NR") ? HEAD : `${HEAD}\nAa;G0001;1;VVD;1;;`);
    if (url.pathname.includes("Chart")) return json({ UitslagPerRegio: [{ StemregioId: 1, AmsterdamseCode: 1, RegioNaam: "Aa", Grootste: "Tegen" }] });
    const detail = JSON.parse(readFileSync(join(import.meta.dir, "../../fixtures/kiesraad/er20230315.json"), "utf8"));
    detail.Stemregio.Partij = ["Voor", "Tegen"].map((Naam, i) => ({ KandidatenlijstId: i, Naam, AantalStemmen: "1", AantalZetels: "0" }));
    return json(detail);
  };

  test("an answer that won nowhere is an empty answer, not an unknown one", async () => {
    const out = await call({ verkiezing: "NR20160406", grootste: "Voor" }, route);
    expect(out.error).toBeUndefined();
    expect(out.gemeenten).toEqual([]);
    expect(notes(out)).toContain('0 gemeenten where "Voor" is the biggest list.');
  });
});

describe("an empty answer under a provincie", () => {
  test("names the provincie and what ran there", async () => {
    const route: Route = (url) => {
      if (url.pathname.endsWith("/gemeenten")) return new Response([HEAD, "Aa;G0001;1;VVD;4;;", "Aa;G0001;1;D66;1;;", "Bb;G0002;2;CDA;4;;"].join("\n"));
      if (url.pathname.includes("Chart")) return json({ UitslagPerRegio: [1, 2].map((i) => ({ StemregioId: i, RegioCode: `G000${i}`, RegioNaam: i === 1 ? "Aa" : "Bb" })) });
      const detail = JSON.parse(readFileSync(join(import.meta.dir, "../../fixtures/kiesraad/er20230315.json"), "utf8"));
      const group = (Name: string, id: number, Value: string) => ({ Name, Options: [{ Id: id, Value }] });
      detail.Regios = { Regios: [group("Provincie", 9, "Overijssel"), group("Gemeente", 1, "Aa")] };
      return json(detail);
    };
    const ran = await call({ verkiezing: "GR2022", grootste: "D66", provincie: "Overijssel" }, route);
    expect(notes(ran)).toContain('0 gemeenten in Overijssel where "D66" is the biggest list. Its lists that ran there: D66.');
    const none = await call({ verkiezing: "GR2022", grootste: "CDA", provincie: "Overijssel" }, route);
    expect(notes(none)).toContain('0 gemeenten in Overijssel where "CDA" is the biggest list. No list of it ran there.');
  });
});
