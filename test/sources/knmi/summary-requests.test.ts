/** knmi_summary request counts: which station × decade requests go out. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { HISTORY } from "../../../src/sources/knmi/history.ts";
import { runDriven, text, world, type Route } from "../../support/effect.ts";
import { callE, knmiRoute } from "./fake.ts";

const dataUrls = () => world().calls.map((c) => c.url).filter((u) => u.includes("daggegevens?") && !u.includes("stns=ALL"));

/** The years of the fake's stations, apart from HISTORY, which a test hides. */
const YEARS: Readonly<Record<number, [number, number]>> = { 210: [1951, 2016], 391: [1990, 9999] };

/** Like KNMI: no rows for years a station did not exist. */
function existing(base: Route = knmiRoute()): Route {
  return (u, c) => {
    const r = base(u, c);
    if (!r || u.searchParams.get("stns") === "ALL") return r;
    return Promise.resolve(r).then(async (res) => {
      const body = (await (res as Response).text()).split("\n").filter((l) => {
        if (l.startsWith("#")) return true;
        const [stn, date] = l.split(",");
        const [from, to] = YEARS[Number(stn)] ?? [0, 9999];
        const year = Number(date?.slice(0, 4));
        return year >= from && year <= to;
      });
      return text(body.join("\n"));
    });
  };
}

const INPUT = { stations: ["391", "210"], van: "1901", tot: "2026", per: "jaar", variabelen: ["temperatuur"] };

/** Runs `f` with the first year of these stations unknown, so nothing can be skipped. */
async function withoutHistory<A>(codes: readonly number[], f: () => Promise<A>): Promise<A> {
  const table = HISTORY as unknown as Record<number, { sinds: number | null }>;
  const saved = codes.map((c) => [c, table[c]!] as const);
  for (const [c, h] of saved) table[c] = { ...h, sinds: null };
  try {
    return await f();
  } finally {
    for (const [c, h] of saved) table[c] = h;
  }
}

describe("knmi_summary: decades before a station existed", () => {
  test("they are not requested, and the answer is the same", async () => {
    const route = existing();
    const full = await withoutHistory([391, 210], () => runDriven(callE("knmi_summary", INPUT), { route }));
    expect(dataUrls()).toHaveLength(26);
    const skipped = await runDriven(callE("knmi_summary", INPUT), { route });
    expect(skipped).toEqual(full);
    // 391 since 1990: from the decade of 1989; 210 1951-2016: the decades that touch 1950-2017
    expect(dataUrls().map((u) => `${new URL(u).searchParams.get("stns")} ${new URL(u).searchParams.get("start")?.slice(0, 4)}`).sort()).toEqual(
      ["210 1941", "210 1951", "210 1961", "210 1971", "210 1981", "210 1991", "210 2001", "210 2011", "391 1981", "391 1991", "391 2001", "391 2011", "391 2021"],
    );
  });
});
