// The server refuses a query string over about 2 kB (HTTP 404, seen live with 29 courts): the courts are split over
// requests, and the answers added up.
import { describe, expect, test } from "bun:test";
import { count, search, searchMany, type Zoek } from "../../../src/sources/rechtspraak/search.ts";
import { runDriven, text, world, type Route } from "../../support/effect.ts";

const COURTS = Array.from({ length: 30 }, (_, i) => `http://standaarden.overheid.nl/owms/terms/Rechtbank_nummer_${String(i).padStart(2, "0")}`);

function entry(n: number): string {
  return `<entry><id>ECLI:NL:X:2010:${n}</id><title>ECLI:NL:X:2010:${n}, Rechtbank, 01-01-2010, ${n}</title><updated>2020-01-01T00:00:${String(n).padStart(2, "0")}Z</updated></entry>`;
}

/** One ruling per court, numbered by court: the higher the number, the later modified. */
const server: Route = (u) => {
  if (u.search.length > 2048) return text("404 - File or directory not found.", 404);
  const desc = u.searchParams.get("sort") !== "ASC";
  const ids = u.searchParams.getAll("creator").map((c) => Number(c.slice(-2))).sort((a, b) => (desc ? b - a : a - b));
  const from = Number(u.searchParams.get("from") ?? 0);
  const shown = ids.slice(from, from + Number(u.searchParams.get("max")));
  return text(`<feed><subtitle>Aantal gevonden ECLI's: ${ids.length}</subtitle>${shown.map(entry).join("")}</feed>`, 200, "application/atom+xml");
};

const zoek: Zoek = { instanties: COURTS, datum: ["2010-01-01", "2010-12-31"], alleenDoc: true, sort: "DESC" };

describe("more courts than one request holds", () => {
  test("count adds the parts up", async () => {
    expect(await runDriven(count(zoek), { route: server })).toBe(30);
    expect(world().calls.length).toBeGreaterThan(1);
  });

  test.each(["DESC", "ASC"] as const)("search merges the parts by modification date, %s, at an offset too", async (sort) => {
    const page = await runDriven(search({ ...zoek, sort }, 3, 2), { route: server });
    expect(page.totaal).toBe(30);
    expect(page.hits.map((h) => h.ecli.split(":").at(-1))).toEqual(sort === "DESC" ? ["27", "26", "25"] : ["2", "3", "4"]);
  });

  test("a few courts stay one request", async () => {
    await runDriven(count({ ...zoek, instanties: COURTS.slice(0, 11) }), { route: server });
    expect(world().calls).toHaveLength(1);
  });
});

/** 6000 rulings for every part of the split, newest first. */
const deep: Route = (u) => {
  if (u.search.length > 2048) return text("404", 404);
  const from = Number(u.searchParams.get("from") ?? 0);
  const part = u.searchParams.getAll("creator")[0]?.endsWith("00") ? 0 : 1;
  const max = Math.max(0, Math.min(Number(u.searchParams.get("max")), 3000 - from));
  const entries = Array.from({ length: max }, (_, i) => `<entry><id>ECLI:NL:X:2010:${part}-${from + i}</id><title>x</title><updated>${String(100000 - (from + i))}-${part}</updated><summary>naald ${from + i}</summary></entry>`);
  return text(`<feed><subtitle>Aantal gevonden ECLI's: 3000</subtitle>${entries.join("")}</feed>`, 200, "application/atom+xml");
};

describe("the deepest offset of a split search", () => {
  const scan = (from: number, limit = 10_000, re: RegExp | undefined = /naald/) => runDriven(searchMany(zoek, limit, { from, pages: 3, ...(re ? { re } : {}) }), { route: deep });

  test("a scan stops there with what it found, and offers no offset that cannot be followed", async () => {
    const r = await scan(3000);
    expect(r.hits).toHaveLength(2000);
    expect(r).toMatchObject({ gescand: 2000, diep: true });
    expect(r.volgende).toBeUndefined();
  });

  test("a list stops there too", async () => {
    const r = await scan(4990, 20, undefined);
    expect(r.hits).toHaveLength(10);
    expect(r.diep).toBe(true);
    expect(r.volgende).toBeUndefined();
  });

  test("before it, volgende goes on as usual", async () => {
    const r = await scan(0, 5);
    expect(r.volgende).toBe(5);
    expect(r.diep).toBeUndefined();
  });

  test("from there on it is refused without a request", async () => {
    await expect(scan(5000)).rejects.toThrow("offset");
    expect(world().calls).toHaveLength(0);
  });
});
