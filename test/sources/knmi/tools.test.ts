import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Clock, Effect } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { fetchDaily, SHUTDOWN_MESSAGE } from "../../../src/sources/knmi/client.ts";
import { source } from "../../../src/sources/knmi/index.ts";
import { BRON_BY_ID } from "../../../src/sources/overheid/bronnen.ts";
import { drive, json, runDriven, runTest, text, world, type Route } from "../../support/effect.ts";
import { callE, knmiRoute, notes, NOW, rows } from "./fake.ts";
import { rainRoute } from "./rain-fake.ts";

describe("knmi source", () => {
  test("id, licence, five read-only tools, no raw tool", () => {
    expect(source.id).toBe("knmi");
    expect(source.licence).toBe("CC BY 4.0 (bron: KNMI)");
    expect(source.defaultTtlSeconds).toBe(86_400);
    expect(source.cacheMaxMb).toBe(100);
    expect(source.tools.map((t) => t.name)).toEqual(["knmi_stations", "knmi_daily", "knmi_hourly", "knmi_summary", "knmi_rain"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.raw).toBeUndefined();
    }
  });

  test("every parameter is described; the shared names are the same across the data tools", () => {
    const props = (n: string) => (inputJsonSchema(source.tools.find((t) => t.name === n)?.parameters as never) as { properties: Record<string, { description?: string }> }).properties;
    for (const t of source.tools) for (const [k, p] of Object.entries(props(t.name))) expect([`${t.name}.${k}`, Boolean(p.description)]).toEqual([`${t.name}.${k}`, true]);
    for (const k of ["stations", "bij", "variabelen", "van", "tot"]) {
      expect(Object.keys(props("knmi_daily"))).toContain(k);
      expect(Object.keys(props("knmi_hourly"))).toContain(k);
    }
  });

  test("daily and hourly descriptions say the data runs about 2 days behind; daily routes long spans to knmi_summary", () => {
    const d = (n: string) => source.tools.find((t) => t.name === n)?.description ?? "";
    expect(d("knmi_daily")).toContain("about 2 days behind");
    expect(d("knmi_hourly")).toContain("about 2 days behind");
    expect(d("knmi_daily")).toContain("knmi_summary");
    // 600, not 560: without the sentence on the file link a model reads "At most 366 days" and never asks the long period
    for (const t of source.tools) expect(t.description.length).toBeLessThan(600);
    for (const n of ["knmi_daily", "knmi_hourly"]) expect(d(n)).toContain("the error gives a link to KNMI's own CSV");
  });

  test("documented examples decode: stations ['260', 'De Bilt'], groups and codes mixed", async () => {
    const r = await runDriven(callE("knmi_daily", { stations: ["260", "De Bilt"], variabelen: ["temperatuur", "FXX"], van: "2025-12", tot: "2025-12" }), { route: knmiRoute() });
    expect(r.stations).toEqual([{ code: 260, naam: "De Bilt" }]);
    expect(Object.keys(rows(r)[0] ?? {})).toEqual(["station", "datum", "TG", "TN", "TX", "FXX"]);
  });
});

test("one wording for the delay of the rain gauges: tool, skill, source page, route advice and the note of a call", async () => {
  const page = (path: string) => readFileSync(join(import.meta.dirname, "..", "..", "..", path), "utf8").replace(/\s+/g, " ");
  const r = await runDriven(callE("knmi_rain", { stations: ["666"], van: "2026", per: "jaar" }, NOW), { route: rainRoute() });
  const english = [source.tools.find((t) => t.name === "knmi_rain")?.description ?? "", page("skills/knmi/SKILL.md"), page("docs/sources/knmi.md"), notes(r)];
  for (const text of english) {
    expect(text).toContain("up to about a month behind");
    expect(text).not.toContain("3 to 5 weeks");
  }
  const advice = BRON_BY_ID.get("knmi-klimatologie")?.let;
  expect(advice).toContain("tot ongeveer een maand achter");
  expect(advice).not.toContain("3 tot 5 weken");
});

describe("deadlines and timeouts", () => {
  test("only knmi_summary and knmi_rain have the 180 s deadline (their routes time out at 60 s); the rest stays at 20 s", () => {
    expect(source.tools.filter((t) => t.deadlineSeconds !== undefined).map((t) => [t.name, t.deadlineSeconds])).toEqual([["knmi_summary", 180], ["knmi_rain", 180]]);
  });

  test("a route that never answers is cut at 20 s per attempt", async () => {
    const hang = () => new Promise<Response>(() => undefined);
    const started = Effect.gen(function* () {
      const t0 = yield* Clock.currentTimeMillis;
      const exit = yield* Effect.exit(fetchDaily([260], ["TG"], "2025-12-01", "2025-12-02"));
      return { exit, ms: (yield* Clock.currentTimeMillis) - t0 };
    }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 }));
    const { exit, ms } = await runTest(drive(started), { clock: "test", route: hang as never });
    expect(exit._tag).toBe("Failure");
    expect(ms).toBeGreaterThanOrEqual(20_000);
    expect(ms).toBeLessThan(21_000);
  });
});

describe("upstream failures", () => {
  function viaMcp(route: Route, name: string, input: Record<string, unknown>) {
    return runDriven(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
        const listed = yield* client.listTools({});
        const result = yield* client.callTool({ name, arguments: input });
        return { names: listed.tools.map((t) => t.name), result };
      }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 })),
      { route },
    );
  }
  const body = (r: { content: readonly unknown[] }) => {
    const first = r.content[0] as { type: string; text?: string } | undefined;
    return first?.type === "text" ? (first.text ?? "") : "";
  };

  test("MCP round trip: tools listed, daily answered", async () => {
    const { names, result } = await viaMcp(knmiRoute(), "knmi_daily", { stations: ["260"], van: "2025-12-01", tot: "2025-12-02", variabelen: ["TG"] });
    expect(names).toEqual(["knmi_stations", "knmi_daily", "knmi_hourly", "knmi_summary", "knmi_rain"]);
    expect(result.isError).toBeFalsy();
    expect(body(result)).toContain("De Bilt");
  });

  test.each(["knmi_stations", "knmi_daily", "knmi_hourly", "knmi_summary", "knmi_rain"])("%s: an upstream 500 is an isError result", async (name) => {
    const { result } = await viaMcp(() => json({}, 500), name, name === "knmi_stations" ? {} : { stations: ["260"], ...(name === "knmi_daily" || name === "knmi_hourly" ? {} : { van: "2025" }) });
    expect(result.isError).toBe(true);
    expect(body(result)).toContain("knmi");
  });

  test("an HTML 200 (the script endpoint gone) says KNMI announced it will stop", async () => {
    const { result } = await viaMcp(() => text("<html><body>Verplaatst</body></html>", 200, "text/html"), "knmi_daily", { stations: ["260"] });
    expect(result.isError).toBe(true);
    expect(body(result)).toContain("KNMI announced it will stop");
    expect(SHUTDOWN_MESSAGE).toContain("KNMI Data Platform");
  });

  test("a 404 says the same", async () => {
    const { result } = await viaMcp(() => text("gone", 404), "knmi_stations", {});
    expect(result.isError).toBe(true);
    expect(body(result)).toContain("KNMI announced it will stop");
  });

  test("an HTML 200 is not stored as the stale fallback", async () => {
    let html = true;
    const k = knmiRoute();
    const route: Route = (u, c) => (html ? text("<html>x</html>", 200, "text/html") : k(u, c));
    const exit = await runDriven(
      Effect.gen(function* () {
        const bad = yield* Effect.exit(callE("knmi_daily", { stations: ["260"], van: "2025-12-01", tot: "2025-12-02" }));
        html = false;
        const ok = yield* callE("knmi_daily", { stations: ["260"], van: "2025-12-01", tot: "2025-12-02" });
        return { bad, ok };
      }),
      { route },
    );
    expect(exit.bad._tag).toBe("Failure");
    expect(rows(exit.ok)).toHaveLength(2);
  });

  test("stale fallback of the data route: KNMI down after the TTL, the stored rows answer", async () => {
    let down = false;
    const k = knmiRoute();
    const route: Route = (u, c) => (down ? json({}, 500) : k(u, c));
    const input = { stations: ["260"], van: "2026-12-01", tot: "2026-12-05", variabelen: ["TG"] };
    const [fresh, stale] = await runDriven(
      Effect.gen(function* () {
        const a = yield* callE("knmi_daily", input);
        down = true;
        // 3 h TTL of a recent period is over; the station list (1 day) is still fresh
        yield* TestClock.adjust("5 hours");
        const b = yield* callE("knmi_daily", input, NOW + 5 * 3_600_000);
        return [a, b] as const;
      }),
      { route },
    );
    expect(stale).toEqual(fresh);
  });

  test("a closed period is cached for 30 days: no second request an hour later", async () => {
    const route = knmiRoute();
    await runDriven(
      Effect.gen(function* () {
        const input = { stations: ["260"], van: "2025-03-01", tot: "2025-03-05", variabelen: ["TG"] };
        yield* callE("knmi_daily", input);
        yield* TestClock.adjust("6 hours");
        yield* callE("knmi_daily", input, NOW + 6 * 3_600_000);
      }),
      { route },
    );
    expect(world().calls.filter((c) => c.url.includes("stns=260&"))).toHaveLength(1);
  });
});
