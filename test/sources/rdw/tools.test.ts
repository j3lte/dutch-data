import { describe, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { DEFAULT_TIMEOUT_MS, soql } from "../../../src/sources/rdw/client.ts";
import { source } from "../../../src/sources/rdw/index.ts";
import { drive, json, runDriven, runTest, type Route } from "../../support/effect.ts";
import { rdwRoute, VEHICLE_SETS } from "./support.ts";

describe("rdw source", () => {
  test("read-only tools, optional app token, no raw tool", () => {
    expect(source.tools.map((t) => t.name)).toEqual(["rdw_vehicle", "rdw_apk", "rdw_fleet_count", "rdw_parking", "rdw_parking_now"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.raw).toBeUndefined();
    }
    expect(source.optionalEnv).toEqual(["RDW_APP_TOKEN"]);
    expect(source.requiresEnv).toBeUndefined();
  });

  test("every parameter is described", () => {
    for (const t of source.tools) {
      const props = (inputJsonSchema(t.parameters) as { properties: Record<string, { description?: string }> }).properties;
      for (const [k, p] of Object.entries(props)) expect([`${t.name}.${k}`, Boolean(p.description)]).toEqual([`${t.name}.${k}`, true]);
    }
  });

  test("short descriptions: they are paid on every prompt", () => {
    // rdw_parking says what it covers (zones, garages, P+R), how to name the gemeente, what lat/lon is, that doubles are merged and what it lacks; rdw_fleet_count carries the fuel × make limit, the proxy and the stored-value spelling, rdw_parking_now that it is live and what is missing from it: a model without the skill needs them
    for (const t of source.tools) expect(t.description.length).toBeLessThan(t.name === "rdw_fleet_count" ? 900 : t.name === "rdw_parking" ? 620 : t.name === "rdw_parking_now" ? 560 : 420);
  });
});

describe("deadlines and timeouts", () => {
  test("the default deadline (60 s) is enough for the lookups: every route times out at 30 s", () => {
    for (const t of source.tools.filter((x) => x.name !== "rdw_fleet_count")) expect(t.deadlineSeconds).toBeUndefined();
    expect(DEFAULT_TIMEOUT_MS).toBe(30_000);
  });

  test("a route that never answers is cut at 30 s per attempt", async () => {
    const hang = () => new Promise<Response>(() => undefined);
    const started = Effect.gen(function* () {
      const t0 = yield* Clock.currentTimeMillis;
      const exit = yield* Effect.exit(soql("keuringen", {}, { retries: 0 }));
      return { exit, ms: (yield* Clock.currentTimeMillis) - t0 };
    });
    const { exit, ms } = await runTest(drive(started), { clock: "test", route: hang as never });
    expect(exit._tag).toBe("Failure");
    expect(ms).toBeGreaterThanOrEqual(30_000);
    expect(ms).toBeLessThan(31_000);
  });
});

describe("MCP round trip", () => {
  function viaMcp(route: Route, input: Record<string, unknown>) {
    return runDriven(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
        const listed = yield* client.listTools({});
        const result = yield* client.callTool({ name: "rdw_vehicle", arguments: input });
        return { names: listed.tools.map((t) => t.name), result };
      }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 })),
      { route },
    );
  }

  test("tools listed, a call answered", async () => {
    const { names, result } = await viaMcp(rdwRoute(VEHICLE_SETS), { kentekens: ["GTZ-35-H"] });
    expect(names).toEqual(["rdw_vehicle", "rdw_apk", "rdw_fleet_count", "rdw_parking", "rdw_parking_now"]);
    expect(result.isError).toBeFalsy();
    const first = result.content[0];
    expect(first?.type === "text" ? first.text : "").toContain("SPORTAGE");
  });

  test("an upstream 500 is an isError result naming the source", async () => {
    const { result } = await viaMcp(() => json({}, 500), { kentekens: ["GTZ35H"] });
    expect(result.isError).toBe(true);
    const first = result.content[0];
    expect(first?.type === "text" ? first.text : "").toContain("rdw upstream error");
  });
});
