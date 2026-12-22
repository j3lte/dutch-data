// The server refuses a query string over about 2 kB (HTTP 404, seen live with 29 courts): the courts are split over
// requests, and the answers added up.
import { describe, expect, test } from "bun:test";
import { count, search, type Zoek } from "../../../src/sources/rechtspraak/search.ts";
import { runTest, text, world, type Route } from "../../support/effect.ts";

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
    expect(await runTest(count(zoek), { route: server })).toBe(30);
    expect(world().calls.length).toBeGreaterThan(1);
  });

  test.each(["DESC", "ASC"] as const)("search merges the parts by modification date, %s, at an offset too", async (sort) => {
    const page = await runTest(search({ ...zoek, sort }, 3, 2), { route: server });
    expect(page.totaal).toBe(30);
    expect(page.hits.map((h) => h.ecli.split(":").at(-1))).toEqual(sort === "DESC" ? ["27", "26", "25"] : ["2", "3", "4"]);
  });

  test("a few courts stay one request", async () => {
    await runTest(count({ ...zoek, instanties: COURTS.slice(0, 11) }), { route: server });
    expect(world().calls).toHaveLength(1);
  });
});
