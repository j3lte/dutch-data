// 401/403 hint for APIs that need a personal key: dutch-data sends no keys, so the hint says so and points to a
// keyless route. Host matching is exact host or subdomain, https only. Offline: mocked fetch.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { UpstreamError } from "../../../src/errors.ts";
import { getJson, keyHint } from "../../../src/sources/overheid/http.ts";
import { cleanupTempDirs, mockFetch, restoreFetch, text, useTempConfig } from "../../helpers.ts";

beforeEach(() => {
  useTempConfig();
});
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

describe("keyHint", () => {
  test.each([
    ["https://api.dataplatform.knmi.nl/open-data/v1/datasets", "knmi"],
    ["https://api.kvk.nl/api/v2/zoeken", "kvk"],
    ["https://api.dnb.nl/statistics", "dnb"],
    ["https://api.developer.overheid.nl/api-register/v1/apis", "api-register"],
  ])("%s → not supported, look up '%s'", (url, id) => {
    for (const status of [401, 403]) {
      const hint = keyHint(url, status);
      expect(hint).toContain("needs a personal key, which dutch-data does not support (yet)");
      expect(hint).toContain(`overheid_sources query "${id}"`);
      expect(hint).toContain("overheid_route");
    }
  });
  test("exact host or a subdomain only, https only", () => {
    expect(keyHint("https://sub.api.kvk.nl/x", 401)).toContain('"kvk"');
    expect(keyHint("https://API.KVK.NL/x", 401)).toContain('"kvk"');
    expect(keyHint("https://api.kvk.nl.evil.example/x", 401)).toBe("");
    expect(keyHint("https://evilapi.kvk.nl/x", 401)).toBe("");
    expect(keyHint("https://kvk.nl/x", 401)).toBe("");
    expect(keyHint("http://api.kvk.nl/x", 401)).toBe("");
    expect(keyHint("https://example.org/?u=https://api.kvk.nl", 401)).toBe("");
    expect(keyHint("https://opendata.rdw.nl/resource/m9d7-ebf2.json", 403)).toBe(""); // RDW needs no key
    expect(keyHint("https://93.184.216.34/x", 401)).toBe("");
    expect(keyHint("not a url", 401)).toBe("");
  });
  test("other statuses get no hint", () => {
    for (const status of [400, 404, 429, 500]) expect(keyHint("https://api.dataplatform.knmi.nl/x", status)).toBe("");
  });
});

describe("requests", () => {
  test("no credentials are sent; a 401 from a keyed host carries the hint", async () => {
    const calls = mockFetch(() => text("unauthorized", 401));
    // trusted skips the DNS-based public-host check, which needs the network
    const err = await getJson("https://api.dataplatform.knmi.nl/open-data/v1/datasets", { trusted: true, retries: 0 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(401);
    expect((err as UpstreamError).message).toContain("does not support (yet)");
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0]!.headers).sort()).toEqual(["accept", "user-agent"]);
  });
  test("a 401 from another host is left as is", async () => {
    mockFetch(() => text("unauthorized", 401));
    const err = await getJson("https://data.overheid.nl/x", { trusted: true, retries: 0 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).message).not.toContain("personal key");
  });
});
