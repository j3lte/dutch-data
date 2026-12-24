import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { apiUrl, get, LUCHT_THROTTLE, pages, utcParam, type Measurement, type Page } from "../../../src/sources/lucht/client.ts";
import { json, runDriven, runDrivenExit, world, type Route } from "../../support/effect.ts";
import { fixture } from "./helpers.ts";

const route: Route = (u) => {
  if (u.pathname !== "/open_api/measurements") return undefined;
  return json(fixture(u.searchParams.get("page") === "2" ? "measurements-page-2.json" : "measurements-page-1.json"));
};

describe("utcParam", () => {
  test.each([
    [Date.UTC(2026, 11, 20, 0, 0, 0), "2026-12-20T00:00:00Z"],
    [Date.UTC(2026, 6, 1, 13, 5, 9, 999), "2026-07-01T13:05:09Z"],
  ])("%p → %p", (ms, s) => {
    expect(utcParam(ms)).toBe(s);
  });
});

describe("apiUrl", () => {
  test("leaves out undefined values and keeps the key order", () => {
    expect(apiUrl("/measurements", { station_number: "NL01491", formula: undefined, start: "2026-12-20T00:00:00Z", page: 1 })).toBe(
      "https://api.luchtmeetnet.nl/open_api/measurements?station_number=NL01491&start=2026-12-20T00%3A00%3A00Z&page=1",
    );
    expect(apiUrl("/stations")).toBe("https://api.luchtmeetnet.nl/open_api/stations");
  });
});

test("the throttle is 2 per second with a 90 per 5 minutes window", () => {
  expect(LUCHT_THROTTLE).toEqual({ key: "lucht", perSecond: 2, window: { max: 90, ms: 300_000 } });
});

describe("pages", () => {
  test("fetches page 1, then the others, and concatenates the data in order", async () => {
    const rows = await runDriven(pages<Measurement>("/measurements", { station_number: "NL01491" }), { route });
    expect(rows.map((r) => r.formula)).toEqual(["NO2", "PM10", "O3"]);
    expect(rows[1]?.value).toBe(-0.4);
    const urls = world().calls.map((c) => new URL(c.url));
    expect(urls.map((u) => u.searchParams.get("page"))).toEqual(["1", "2"]);
    expect(urls.every((u) => u.searchParams.get("station_number") === "NL01491")).toBe(true);
  });

  test("a single page is one request; last_page 0 is an empty list", async () => {
    const empty: Route = () => json({ pagination: { first_page: 1, prev_page: 1, current_page: 1, last_page: 0, next_page: 1, page_list: [] }, data: [] });
    expect(await runDriven(pages("/measurements", {}), { route: empty })).toEqual([]);
    expect(world().calls).toHaveLength(1);
  });

  test("a failing later page fails the whole call", async () => {
    const half: Route = (u) => (u.searchParams.get("page") === "2" ? new Response("no", { status: 404 }) : route(u, undefined as never));
    const exit = await runDrivenExit(pages<Measurement>("/measurements", {}, { }), { route: half });
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("404: no");
  });

  test("caches each page under <key>:p<n>; a second call makes no request", async () => {
    const eff = Effect.gen(function* () {
      const opts = { cache: { key: "m", ttlSeconds: 600 } };
      const a = yield* pages<Measurement>("/measurements", {}, opts);
      const callsAfterFirst = world().calls.length;
      const b = yield* pages<Measurement>("/measurements", {}, opts);
      return { a, b, callsAfterFirst };
    });
    const out = await runDriven(eff, { route });
    expect(out.b).toEqual(out.a);
    expect(out.callsAfterFirst).toBe(2);
    expect(world().calls).toHaveLength(2);
  });
});

describe("get", () => {
  test("returns the parsed body", async () => {
    const page = await runDriven(get<Page<Measurement>>("/measurements", { page: 2 }), { route });
    expect(page.data[0]?.station_number).toBe("NL01493");
  });

  test("valid: an answer failing it is not stored", async () => {
    let empty = true;
    const r: Route = () => json({ data: empty ? [] : [1] });
    const eff = Effect.gen(function* () {
      const opts = { cache: { key: "k", ttlSeconds: 600, valid: (v: { data: number[] }) => v.data.length > 0 } };
      const first = yield* get<{ data: number[] }>("/x", {}, opts);
      empty = false;
      const second = yield* get<{ data: number[] }>("/x", {}, opts);
      return [first.data.length, second.data.length];
    });
    expect(await runDriven(eff, { route: r })).toEqual([0, 1]);
  });
});
