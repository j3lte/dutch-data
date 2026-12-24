// 401/403 hint for APIs that need a personal key: dutch-data sends no keys, so the hint says so and points to a
// keyless route. Host matching is exact host or subdomain, https only. Offline: mocked fetch.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { BREAKER, Breaker } from "../../../src/core/breaker.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { UpstreamError } from "../../../src/core/errors.ts";
import { LUCHT_THROTTLE } from "../../../src/sources/lucht/client.ts";
import { RAAD_THROTTLE } from "../../../src/sources/raad/client.ts";
import { KOOP_SRU_THROTTLE } from "../../../src/sources/shared/koop-sru.ts";
import { getJson, keyHint, requestSpec } from "../../../src/sources/overheid/http.ts";
import { json, runTest, text, world } from "../../support/effect.ts";

const CONFIG = loadConfig({});

describe("keyHint", () => {
  test.each([
    ["https://api.dataplatform.knmi.nl/open-data/v1/datasets", "knmi"],
    ["https://api.kvk.nl/api/v2/zoeken", "kvk"],
    ["https://api.dnb.nl/statistics", "dnb"],
    ["https://api.developer.overheid.nl/api-register/v1/apis", "api-register"],
  ])("%s → not supported, look up '%s'", (url, id) => {
    for (const status of [401, 403]) {
      const hint = keyHint(url, status, CONFIG);
      expect(hint).toContain("needs a personal key, which dutch-data does not support (yet)");
      expect(hint).toContain(`overheid_sources query "${id}"`);
      expect(hint).toContain("overheid_route");
    }
  });
  test("exact host or a subdomain only, https only", () => {
    expect(keyHint("https://sub.api.kvk.nl/x", 401, CONFIG)).toContain('"kvk"');
    expect(keyHint("https://API.KVK.NL/x", 401, CONFIG)).toContain('"kvk"');
    expect(keyHint("https://api.kvk.nl.evil.example/x", 401, CONFIG)).toBe("");
    expect(keyHint("https://evilapi.kvk.nl/x", 401, CONFIG)).toBe("");
    expect(keyHint("https://kvk.nl/x", 401, CONFIG)).toBe("");
    expect(keyHint("http://api.kvk.nl/x", 401, CONFIG)).toBe("");
    expect(keyHint("https://example.org/?u=https://api.kvk.nl", 401, CONFIG)).toBe("");
    expect(keyHint("https://opendata.rdw.nl/resource/m9d7-ebf2.json", 403, CONFIG)).toBe(""); // RDW needs no key
    expect(keyHint("https://93.184.216.34/x", 401, CONFIG)).toBe("");
    expect(keyHint("not a url", 401, CONFIG)).toBe("");
  });
  test("other statuses get no hint", () => {
    for (const status of [400, 404, 429, 500]) expect(keyHint("https://api.dataplatform.knmi.nl/x", status, CONFIG)).toBe("");
  });
});

describe("requests", () => {
  test("no credentials are sent; a 401 from a keyed host carries the hint", async () => {
    // trusted skips the DNS-based public-host check, which needs the network
    const err = await runTest(Effect.flip(getJson("https://api.dataplatform.knmi.nl/open-data/v1/datasets", { trusted: true, retries: 0 })), {
      route: () => text("unauthorized", 401),
    });
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(401);
    expect((err as UpstreamError).message).toContain("does not support (yet)");
    expect(world().calls).toHaveLength(1);
    expect(Object.keys(world().calls[0]!.headers).sort()).toEqual(["accept", "user-agent"]);
  });
  test("a 401 from another host is left as is", async () => {
    const err = await runTest(Effect.flip(getJson("https://data.overheid.nl/x", { trusted: true, retries: 0 })), { route: () => text("unauthorized", 401) });
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).message).not.toContain("personal key");
  });
});

describe("host throttles", () => {
  test("Luchtmeetnet hosts share the lucht source's throttle; other hosts have none", () => {
    for (const url of ["https://api.luchtmeetnet.nl/open_api/stations?page=1", "https://iq.luchtmeetnet.nl/open_api/measurements?x=1", "https://API.Luchtmeetnet.nl/open_api/lki"])
      expect(requestSpec(url).throttle).toEqual(LUCHT_THROTTLE);
    expect(requestSpec("https://repository.overheid.nl/sru?operation=searchRetrieve").throttle).toEqual(KOOP_SRU_THROTTLE);
    expect(requestSpec("https://openbesluitvorming.nl/api/search?query=x").throttle).toBe(RAAD_THROTTLE);
    expect(requestSpec("https://opendata.rdw.nl/resource/m9d7-ebf2.json").throttle).toBeUndefined();
    expect(requestSpec("not a url").throttle).toBeUndefined();
  });
});

describe("cutoff keys", () => {
  test("a caller-supplied URL gets a breaker per host; URLs this source builds share `overheid`", () => {
    expect(requestSpec("https://93.184.216.34/x").breakerKey).toBe("overheid:93.184.216.34");
    expect(requestSpec("https://Data.Example.org:8443/x").breakerKey).toBe("overheid:data.example.org:8443");
    expect(requestSpec("https://data.overheid.nl/data/api/3/action/package_search", { trusted: true }).breakerKey).toBeUndefined();
  });

  test("5 failures on a caller's host do not cut off the catalog", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        for (let i = 0; i < BREAKER.failures; i++) yield* Effect.flip(getJson("https://93.184.216.34/x", { retries: 0 }));
        const callerHost = yield* Breaker.use((b) => b.state("overheid:93.184.216.34"));
        const catalog = yield* getJson<{ ok: boolean }>("https://data.overheid.nl/data/api/3/action/package_search", { trusted: true, retries: 0 });
        return { callerHost, catalog };
      }),
      { route: (u) => (u.hostname === "93.184.216.34" ? text("boom", 503) : json({ ok: true })) },
    );
    expect(r.callerHost._tag).toBe("open");
    expect(r.catalog).toEqual({ ok: true });
  });
});
