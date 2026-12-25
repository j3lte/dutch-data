/** knmi_summary asks one request per decade for the stations not yet cached, and stores each station's part. */
import { describe, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { withDeadline } from "../../../src/core/deadline.ts";
import { looksLikeKnmiCsv, parseKnmiCsv, splitKnmiCsv } from "../../../src/sources/knmi/csv.ts";
import { dailyUrl, fetchDaily, fetchDailyEach } from "../../../src/sources/knmi/client.ts";
import { drive, runDriven, runTest, text, world, type Route } from "../../support/effect.ts";
import { until } from "../../support/latch.ts";
import { callE, knmiRoute, NOW, rows } from "./fake.ts";

const asked = () =>
  world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.pathname.endsWith("/daggegevens") && u.searchParams.get("stns") !== "ALL")
    .map((u) => `${u.searchParams.get("stns")} ${u.searchParams.get("start")?.slice(0, 4)}`)
    .sort();

const FIVE = ["260", "235", "280", "310", "380"];
const summary = (stations: readonly string[]) => callE("knmi_summary", { stations, van: "1991", tot: "2020", per: "jaar", variabelen: ["temperatuur"] });

describe("knmi_summary: one request per decade", () => {
  test("five stations over three decades: three requests; again none; a new station only itself", async () => {
    const out = await runDriven(
      Effect.gen(function* () {
        yield* summary(FIVE);
        const first = asked();
        world().calls.length = 0;
        yield* summary(FIVE);
        const second = asked();
        const third = yield* summary(["260", "235", "280", "310", "344"]);
        return { first, second, added: asked(), third };
      }),
      { route: knmiRoute() },
    );
    expect(out.first).toEqual(["260:235:280:310:380 1991", "260:235:280:310:380 2001", "260:235:280:310:380 2011"]);
    expect(out.second).toEqual([]);
    expect(out.added).toEqual(["344 1991", "344 2001", "344 2011"]);
    expect(rows(out.third)).toHaveLength(150);
  });

  test("the rows equal those of separate single-station calls", async () => {
    const joint = await runDriven(summary(["260", "235"]), { route: knmiRoute() });
    const a = await runDriven(summary(["260"]), { route: knmiRoute() });
    const b = await runDriven(summary(["235"]), { route: knmiRoute() });
    expect(rows(joint)).toEqual([...rows(a), ...rows(b)]);
  });

  test("a stored part serves a single-station request, and a single answer serves a joint one", async () => {
    const out = await runDriven(
      Effect.gen(function* () {
        yield* summary(["260", "235"]);
        world().calls.length = 0;
        yield* summary(["260"]);
        const single = asked();
        yield* summary(["280"]);
        world().calls.length = 0;
        yield* summary(["280", "310", "260"]);
        return { single, joint: asked() };
      }),
      { route: knmiRoute() },
    );
    expect(out.single).toEqual([]);
    expect(out.joint).toEqual(["310 1991", "310 2001", "310 2011"]);
  });

  test("KNMI refuses the joint request: each station alone", async () => {
    const base = knmiRoute();
    const route: Route = (u, c) => (u.searchParams.get("stns")?.includes(":") ? text("boom", 500) : base(u, c));
    const r = await runDriven(summary(["260", "235"]), { route });
    expect(rows(r)).toHaveLength(60);
    expect(asked().filter((x) => !x.includes(":"))).toEqual(["235 1991", "235 2001", "235 2011", "260 1991", "260 2001", "260 2011"]);
  });

  test("KNMI down: the stored parts stand in", async () => {
    let down = false;
    const base = knmiRoute();
    const route: Route = (u, c) => (down ? text("down", 503) : base(u, c));
    const open = { stations: ["260", "235"], van: "2021", per: "jaar", tot: "2026", variabelen: ["temperatuur"] };
    const out = await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const before = yield* drive(callE("knmi_summary", open));
        down = true;
        const after = yield* drive(callE("knmi_summary", open, NOW + 4 * 3_600_000));
        return { before, after };
      }),
      { route, clock: "test" },
    );
    expect(out.after.rijen).toEqual(out.before.rijen as never);
  });
});

describe("splitKnmiCsv", () => {
  const vars = ["TG", "TX"];
  const load = async (stns: number[]) => ((await knmiRoute()(new URL(dailyUrl(stns, vars, "2020-01-01", "2020-01-05")), {} as never)) as Response).text();

  test("each part parses like a single answer: its own rows and station line, header only without rows", async () => {
    const parts = splitKnmiCsv(await load([260, 235]), [260, 235, 999]);
    const single = parseKnmiCsv(await load([235]));
    expect(parseKnmiCsv(parts.get(235)!).rows).toEqual(single.rows);
    expect(parseKnmiCsv(parts.get(235)!).columns).toEqual(single.columns);
    expect(parseKnmiCsv(parts.get(235)!).stations.map((s) => s.code)).toEqual([235]);
    expect(looksLikeKnmiCsv(parts.get(999)!)).toBe(true);
    expect(parseKnmiCsv(parts.get(999)!).rows).toEqual([]);
  });

  test.each([["", undefined], [", with expected stations", [260, 235]]])("a joint request cut by its own call's deadline does not fail another call that waits with time left%s", async (_n, expected) => {
    const base = knmiRoute();
    // the first request never answers
    const route: Route = (u, ctx) => (world().calls.length === 1 ? new Promise<Response>(() => {}) : base(u, ctx));
    const load = (stns: number[], seconds: number) => {
      const lengths: number[] = [];
      const o = { ttlSeconds: 60, timeoutMs: 60_000, ...(expected === undefined ? {} : { expect: expected }) };
      return fetchDailyEach(stns, vars, "2020-01-01", "2020-01-05", o, (_, csv) => lengths.push(csv.rows.length)).pipe(Effect.as(lengths), withDeadline("t", seconds));
    };
    const out = await runDriven(
      Effect.gen(function* () {
        const hurried = yield* Effect.forkChild(Effect.exit(load([260, 235], 20)));
        yield* until(() => world().calls.length === 1, "the joint request");
        const patient = yield* Effect.forkChild(Effect.exit(load([260], 170)));
        return { hurried: yield* Fiber.join(hurried), patient: yield* Effect.flatten(Fiber.join(patient)) };
      }),
      { route },
    );
    expect(out.hurried._tag).toBe("Failure");
    expect(out.patient).toEqual([5]);
    expect(world().calls.map((c) => new URL(c.url).searchParams.get("stns"))).toEqual(["260:235", "260"]);
  });

  test("fetchDailyEach stores a station without rows as header only, not as missing", async () => {
    const base = knmiRoute(() => 1);
    const route: Route = (u, ctx) =>
      Promise.resolve(base(u, ctx)).then(async (r) => text((await (r as Response).text()).split("\n").filter((l) => !/^\s*235,/.test(l)).join("\n")));
    const seen: number[] = [];
    await runDriven(
      Effect.gen(function* () {
        yield* fetchDailyEach([260, 235], vars, "2020-01-01", "2020-01-05", { ttlSeconds: 60 }, (stn, csv) => seen.push(csv.rows.length));
        const again = yield* fetchDaily([235], vars, "2020-01-01", "2020-01-05", { ttlSeconds: 60 });
        seen.push(again.rows.length);
      }),
      { route },
    );
    expect(seen).toEqual([5, 0, 0]);
    expect(world().calls).toHaveLength(1);
  });
});
