import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { Effect } from "effect";
import { sources } from "../../../src/app/registry.ts";
import { isCounted, UpstreamError } from "../../../src/core/errors.ts";
import { feedXml, gunzipCapped } from "../../../src/sources/ndw/feed.ts";
import { source } from "../../../src/sources/ndw/index.ts";
import { type Route, runDriven, world } from "../../support/effect.ts";
import { callE, feeds } from "./helpers.ts";

describe("gunzipCapped", () => {
  test("round trip", () => {
    expect(gunzipCapped(gzipSync(Buffer.from("<a>hoi</a>")), 1000)).toBe("<a>hoi</a>");
  });
  test("output over the cap is an UpstreamError (refused), not a crash", () => {
    let e: unknown;
    try {
      gunzipCapped(gzipSync(Buffer.alloc(10_000, 65)), 1000);
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(UpstreamError);
    expect((e as UpstreamError).reason).toBe("refused");
  });
  test("corrupt or truncated gzip is a counted UpstreamError (a read during NDW's rewrite), so the stale value can answer", () => {
    const whole = gzipSync(Buffer.from("<a>hoi</a>".repeat(50)));
    for (const bad of [new Uint8Array([31, 139, 8, 0, 1, 2, 3]), whole.subarray(0, whole.length - 8)]) {
      let e: unknown;
      try {
        gunzipCapped(bad, 1000);
      } catch (x) {
        e = x;
      }
      expect(e).toBeInstanceOf(UpstreamError);
      expect(isCounted(e)).toBe(true);
    }
  });
  test("a body without the gzip magic (already decoded by fetch) is read as it is", () => {
    expect(gunzipCapped(new TextEncoder().encode("<?xml version=\"1.0\"?><a/>"), 1000)).toBe('<?xml version="1.0"?><a/>');
  });
});

describe("feedXml", () => {
  test("fetches the .xml.gz and gunzips it", async () => {
    const xml = await runDriven(feedXml("actueel_beeld"), { route: feeds() });
    expect(xml.startsWith("<?xml")).toBe(true);
    expect(world().calls[0]?.url).toBe("https://opendata.ndw.nu/actueel_beeld.xml.gz");
  });
  test("a compressed body over 8 MB is refused", async () => {
    const big: Route = () => new Response(new Uint8Array(9 * 1024 * 1024), { headers: { "content-type": "application/xml" } });
    const e = await runDriven(Effect.flip(feedXml("actueel_beeld")), { route: big });
    expect(e).toBeInstanceOf(UpstreamError);
  });
});

describe("ndw source", () => {
  test("registered after rws, read-only, with a raw passthrough", () => {
    const ids = sources.map((s) => s.id);
    expect(ids.indexOf("ndw")).toBe(ids.indexOf("rws") + 1);
    expect(source.tools.every((t) => t.readOnly)).toBe(true);
    expect(source.tools.some((t) => t.name === "ndw_raw" && t.raw)).toBe(true);
  });

  test("ndw_raw: the first `limit` situations as XML, with the total", async () => {
    const r = await runDriven(callE("ndw_raw", { feed: "actueel_beeld", limit: 2 }), { route: feeds() });
    expect(r.situaties).toBe(6);
    expect(String(r.xml).match(/<sit:situation /g)).toHaveLength(2);
  });

  test("ndw_raw twice within a minute makes one download, whatever the limit", async () => {
    const [a, b] = await runDriven(Effect.all([callE("ndw_raw", { feed: "actueel_beeld", limit: 2 }), callE("ndw_raw", { feed: "actueel_beeld", limit: 3 })], { concurrency: 1 }), { route: feeds() });
    expect(world().calls.filter((c) => c.url.endsWith("/actueel_beeld.xml.gz"))).toHaveLength(1);
    expect([a?.getoond, b?.getoond, b?.situaties]).toEqual([2, 3, 6]);
  });
});
