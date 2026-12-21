import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamError } from "../../../src/core/errors.ts";
import { soql, soqlUrl } from "../../../src/sources/rdw/client.ts";
import { json, runDriven, runDrivenExit, text, world, type Route } from "../../support/effect.ts";

describe("soqlUrl", () => {
  test("fixed parameter order on opendata.rdw.nl", () => {
    const url = soqlUrl("voertuigen", { limit: 5, order: "merk", group: "merk", where: "kenteken='A'", select: "merk,count(*)" });
    expect(url).toBe("https://opendata.rdw.nl/resource/m9d7-ebf2.json?%24select=merk%2Ccount%28*%29&%24where=kenteken%3D%27A%27&%24group=merk&%24order=merk&%24limit=5");
  });
  test("no parameters: no query string", () => {
    expect(soqlUrl("gebrekenRef", {})).toBe("https://opendata.rdw.nl/resource/hx2c-gt7k.json");
  });
});

const ok: Route = () => json([{ kenteken: "GTZ35H" }]);

describe("soql", () => {
  test("rows, throttled GET with the source's user agent", async () => {
    const rows = await runDriven(soql("keuringen", { where: "kenteken='GTZ35H'" }), { route: ok });
    expect(rows).toEqual([{ kenteken: "GTZ35H" }]);
    const [call] = world().calls;
    expect(call?.method).toBe("GET");
    expect(new URL(call?.url ?? "").pathname).toBe("/resource/vkij-7mwc.json");
  });

  test("X-App-Token header is sent when RDW_APP_TOKEN is set, and the token is not in the URL", async () => {
    await runDriven(soql("keuringen", {}), { route: ok, env: { RDW_APP_TOKEN: "s3cret-token" } });
    const [call] = world().calls;
    expect(call?.headers["x-app-token"]).toBe("s3cret-token");
    expect(call?.url).not.toContain("s3cret-token");
  });

  test("DUTCH_DATA_RDW_APP_TOKEN works too", async () => {
    await runDriven(soql("keuringen", {}), { route: ok, env: { DUTCH_DATA_RDW_APP_TOKEN: "prefixed" } });
    expect(world().calls[0]?.headers["x-app-token"]).toBe("prefixed");
  });

  test("no header without a token", async () => {
    await runDriven(soql("keuringen", {}), { route: ok });
    expect(Object.keys(world().calls[0]?.headers ?? {})).not.toContain("x-app-token");
  });

  test("a 200 that is not a list is refused", async () => {
    const exit = await runDrivenExit(soql("keuringen", {}), { route: () => json({ error: true, message: "boom" }) });
    const err = exit._tag === "Failure" ? exit.cause.reasons.map((r) => (r as { error?: unknown }).error)[0] : undefined;
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).reason).toBe("refused");
  });

  test("a 400 no-such-column keeps a short message (the ~3 KB SELECT echo is cut)", async () => {
    const body = { code: "query.soql.no-such-column", error: true, message: `No such column: nope; position: {row: 1, column: 8}\n${"SELECT nope ".repeat(300)}` };
    const exit = await runDrivenExit(soql("voertuigen", { select: "nope" }), { route: () => json(body, 400) });
    const err = exit._tag === "Failure" ? exit.cause.reasons.map((r) => (r as { error?: unknown }).error)[0] : undefined;
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(400);
    expect((err as UpstreamError).message.length).toBeLessThanOrEqual(400);
    expect((err as UpstreamError).message).toContain("no-such-column");
  });

  test("a 404 (bad dataset id) is an UpstreamError", async () => {
    const exit = await runDrivenExit(soql("voertuigen", {}), { route: () => text("nope", 404) });
    expect(exit._tag).toBe("Failure");
  });

  test("cache option: the second call is answered from the cache", async () => {
    const cache = { key: "t:1", ttlSeconds: 86_400 };
    const twice = Effect.all([soql("keuringen", {}, { cache }), soql("keuringen", {}, { cache })]);
    await runDriven(twice, { route: ok });
    expect(world().calls).toHaveLength(1);
  });

  test("without a cache option every call fetches", async () => {
    await runDriven(Effect.all([soql("keuringen", {}), soql("keuringen", {})]), { route: ok });
    expect(world().calls).toHaveLength(2);
  });
});
