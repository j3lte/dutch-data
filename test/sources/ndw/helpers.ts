/** Shared by the ndw tests: fixtures, the fake NDW feeds, and a tool call like the CLI's. */
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/ndw/index.ts";
import type { Route } from "../../support/effect.ts";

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

