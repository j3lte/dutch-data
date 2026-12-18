import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { sources } from "../../../src/app/registry.ts";
import { UpstreamError } from "../../../src/core/errors.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/ndw/index.ts";
import { feedXml, gunzipCapped } from "../../../src/sources/ndw/feed.ts";
import { type Route, runTest, world } from "../../support/effect.ts";

export function fixtureXml(name: string): string {
  return readFileSync(new URL(`../../fixtures/ndw/${name}`, import.meta.url), "utf8");
}

/** NDW serves the raw gzip as application/xml, without Content-Encoding. */
export function gz(xml: string): Response {
  return new Response(gzipSync(Buffer.from(xml)), { headers: { "content-type": "application/xml" } });
}

export function feeds(o: { traffic?: string; bridges?: string } = {}): Route {
  return (u) => {
    if (u.hostname !== "opendata.ndw.nu") return undefined;
    if (u.pathname === "/actueel_beeld.xml.gz") return gz(o.traffic ?? fixtureXml("actueel_beeld.xml"));
    if (u.pathname === "/planningsfeed_brugopeningen.xml.gz") return gz(o.bridges ?? fixtureXml("brugopeningen.xml"));
    return undefined;
  };
}

function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

export function callE(name: string, input: Record<string, unknown> = {}): Effect.Effect<Record<string, unknown>, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Record<string, unknown>, unknown, ToolServices>);
}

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
  test("corrupt gzip is an UpstreamError", () => {
    expect(() => gunzipCapped(new Uint8Array([31, 139, 8, 0, 1, 2, 3]), 1000)).toThrow(UpstreamError);
  });
});

describe("feedXml", () => {
  test("fetches the .xml.gz and gunzips it", async () => {
    const xml = await runTest(feedXml("actueel_beeld"), { route: feeds() });
    expect(xml.startsWith("<?xml")).toBe(true);
    expect(world().calls[0]?.url).toBe("https://opendata.ndw.nu/actueel_beeld.xml.gz");
  });
  test("a compressed body over 8 MB is refused", async () => {
    const big: Route = () => new Response(new Uint8Array(9 * 1024 * 1024), { headers: { "content-type": "application/xml" } });
    const e = await runTest(Effect.flip(feedXml("actueel_beeld")), { route: big });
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
    const r = await runTest(callE("ndw_raw", { feed: "actueel_beeld", limit: 2 }), { route: feeds() });
    expect(r.situaties).toBe(6);
    expect(String(r.xml).match(/<sit:situation /g)).toHaveLength(2);
  });
});
