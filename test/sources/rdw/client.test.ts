import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamError } from "../../../src/core/errors.ts";
import { soql, soqlUrl } from "../../../src/sources/rdw/client.ts";
import { json, runDriven, runDrivenExit, testSession, text, world, type Route } from "../../support/effect.ts";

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

describe("a token the API refuses", () => {
  const BAD = { code: "permission_denied", error: true, message: "Invalid app_token specified" };
  const refuse: Route = () => json(BAD, 403);
  const TOKEN = { RDW_APP_TOKEN: "fake-token-000000" };
  const ALSO = "The rdw tools also work without the token: correct it or remove it.";

  async function error(env: Record<string, string>, route: Route = refuse): Promise<UpstreamError> {
    const e = await runDriven(Effect.flip(soql("keuringen", {})), { route, env });
    expect(e).toBeInstanceOf(UpstreamError);
    return e as UpstreamError;
  }

  test.each([
    ["set", TOKEN, "the API refused the key in RDW_APP_TOKEN (HTTP 403)"],
    ["set, prefixed", { DUTCH_DATA_RDW_APP_TOKEN: "fake-token-000000" }, "the API refused the key in RDW_APP_TOKEN (HTTP 403)"],
    ["from a proxy", { KEYS_FROM_PROXY: "RDW_APP_TOKEN" }, "KEYS_FROM_PROXY says a proxy adds RDW_APP_TOKEN"],
  ] as const)("%s: refused, and the way out; one request, no retry without the token", async (_name, env, start) => {
    const e = await error(env);
    expect([e.status, e.reason]).toEqual([403, "refused"]);
    expect(e.message).toContain(start);
    expect(e.message).toEndWith(ALSO);
    expect(e.message).not.toContain("fake-token-000000");
    expect(world().calls).toHaveLength(1);
  });

  test("another 403 keeps its error", async () => {
    const e = await error(TOKEN, () => json({ code: "permission_denied", message: "Not for you" }, 403));
    expect([e.status, e.reason]).toEqual([403, "status"]);
    expect(e.message).toContain("Not for you");
  });

  test("without a token the error stays as it is", async () => {
    const e = await error({});
    expect([e.status, e.reason]).toEqual([403, "status"]);
    expect(e.message).toContain("Invalid app_token specified");
    expect(e.message).not.toContain("RDW_APP_TOKEN");
  });

  test("not cached, and a stored copy does not stand in", async () => {
    let refused = false;
    const s = testSession({ env: TOKEN, route: (u, c) => (refused ? refuse(u, c) : json([{ a: "1" }])) });
    try {
      const get = soql("keuringen", {}, { cache: { key: "k", ttlSeconds: 0, staleSeconds: 3600 } });
      expect(await s.run(get)).toEqual([{ a: "1" }]);
      refused = true;
      for (let i = 0; i < 2; i++) expect((await s.run(Effect.flip(get)) as UpstreamError).reason).toBe("refused");
      expect(s.world.calls).toHaveLength(3);
    } finally {
      await s.dispose();
    }
  });
});
