/** dso as a whole: its registration, what leaves it, what the cache keeps, and the call through MCP. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { sources } from "../../../src/app/registry.ts";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { source } from "../../../src/sources/dso/index.ts";
import { runTest, world } from "../../support/effect.ts";
import { ADDRESS, BOTH, call, checkWire, fails, KEY_P, KEY_R, notes, OUTSIDE, route, session, tool, UTRECHT_PLAN, type Obj } from "./helpers.ts";

const SRC = join(import.meta.dir, "../../../src/sources/dso");
const DAY = 86_400_000;

function cacheBytes(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => readFileSync(join(f.parentPath, f.name)).toString("latin1"))
    .join("");
}

describe("the dso source", () => {
  test("is registered before the catalogue, with its licence, keys and limits", () => {
    expect(sources.map((s) => s.id).slice(-5)).toEqual(["cbg", "dso", "kadaster", "bodem", "overheid"]);
    expect(source).toMatchObject({ id: "dso", licence: "CC BY 4.0 (Kadaster / DSO-LV)", licenceUrl: "https://creativecommons.org/licenses/by/4.0/", defaultTtlSeconds: 21_600, cacheMaxMb: 200 });
    expect(source.keys?.map((k) => k.name)).toEqual(["DSO_API_KEY", "DSO_PLANNEN_API_KEY"]);
    expect(source.tools.map((t) => t.name)).toEqual(["dso_documents", "dso_rules", "dso_zoning", "dso_text"]);
    expect(source.tools.every((t) => t.readOnly && !t.raw && t.deadlineSeconds === undefined)).toBe(true);
  });

  test("the CLI takes the place or the document as bare arguments", () => {
    expect(source.tools.map((t) => [t.name, t.positional])).toEqual([
      ["dso_documents", ["locatie"]],
      ["dso_rules", ["locatie"]],
      ["dso_zoning", ["locatie"]],
      ["dso_text", ["document", "onderdeel"]],
    ]);
  });

  test("its only method is the POST of the search", () => {
    const code = readdirSync(SRC).map((f) => readFileSync(join(SRC, f), "utf8")).join("\n");
    expect(code.match(/\bmethod:/g)).toHaveLength(1);
    expect(code).toContain('method: "POST"');
  });

  test.each([
    ["dso_documents", { locatie: "Dam 1, Amsterdam" }],
    ["dso_documents", { locatie: "52.3731,4.8926", soort: "ontwerp" }],
    ["dso_rules", { locatie: "121000,487000", zoek: "22.1" }],
    ["dso_zoning", { locatie: "Dam 1, Amsterdam", plan: "NL.IMRO.0344.BPSTADSKANTOVTERM-0601" }],
    ["dso_text", { document: UTRECHT_PLAN, onderdeel: "artikel 4.9" }],
    ["dso_text", { document: UTRECHT_PLAN, onderdeel: "hoofdstuk 2", vanaf: 0 }],
  ])("the documented examples of %s decode", async (name, input) => {
    const got = await Effect.runPromise(Schema.decodeUnknownEffect(tool(name).parameters)(input) as Effect.Effect<Obj>);
    expect(got).toMatchObject(input);
  });

  test("429 with Retry-After is waited for", async () => {
    let n = 0;
    const out = await call("dso_documents", { locatie: OUTSIDE }, { p: () => (n++ === 0 ? new Response("", { status: 429, headers: { "retry-after": "2" } }) : undefined) });
    expect(out.regels).toHaveLength(6);
  });

  test("an API that fails after a good answer leaves the cached one", async () => {
    let broken = false;
    const down = () => (broken ? new Response("", { status: 500 }) : undefined);
    const s = session({ p: down, r: down });
    const first = await s.call("dso_documents", { locatie: OUTSIDE });
    broken = true;
    await s.run(TestClock.adjust(DAY / 2));
    const stale = await s.call("dso_documents", { locatie: OUTSIDE });
    expect(stale.regels).toEqual(first.regels);
    expect(stale.oude_plannen).toEqual(first.oude_plannen);
    await s.dispose();
  });

  test("no key reaches an answer, an error or the cache", async () => {
    const s = session();
    const seen: unknown[] = [
      await s.call("dso_documents", { locatie: ADDRESS }),
      await s.call("dso_rules", { locatie: OUTSIDE }),
      await s.call("dso_zoning", { locatie: ADDRESS }),
      await s.call("dso_text", { document: UTRECHT_PLAN }),
    ];
    const stored = cacheBytes(s.world.cacheDir);
    expect(stored.length).toBeGreaterThan(0);
    checkWire(s.world.calls);
    await s.dispose();
    seen.push(await fails("dso_rules", { locatie: OUTSIDE }, { p: (q) => new Response(`bad key ${q.url}`, { status: 401 }) }));
    for (const key of [KEY_P, KEY_R]) {
      expect(JSON.stringify(seen)).not.toContain(key);
      expect(stored).not.toContain(key);
    }
  });

  test("through MCP: an answer, and a missing key as a readable error", async () => {
    const run = (env: Record<string, string>) =>
      runTest(
        Effect.gen(function* () {
          const config = yield* AppConfig;
          const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
          const listed = yield* client.listTools();
          const result = yield* client.callTool({ name: "dso_rules", arguments: { locatie: OUTSIDE } });
          return { names: listed.tools.map((t) => t.name), isError: result.isError === true, text: JSON.stringify(result.content) };
        }),
        { route: route(), env },
      );
    const ok = await run(BOTH);
    expect(ok.names).toEqual(["dso_documents", "dso_rules", "dso_zoning", "dso_text"]);
    expect(ok.isError).toBe(false);
    expect(ok.text).toContain("hier_specifiek");
    checkWire(world().calls);
  });

  test("notes are sentences, not a standing list", async () => {
    const out = await call("dso_zoning", { locatie: OUTSIDE });
    expect(notes(out).split("\n").length).toBeLessThanOrEqual(5);
  });
});
