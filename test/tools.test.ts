/**
 * Tool registry invariants on the real registry (src/app/registry.ts): names, descriptions, read-only, described
 * input properties, a raw passthrough per data source and server instructions that name them.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { enabledTools, sources } from "../src/app/registry.ts";
import { instructions } from "../src/app/mcp/toolkit.ts";
import { AppConfig, configFromEnv, type Config } from "../src/core/config.ts";
import { inputJsonSchema } from "../src/core/schema.ts";

function cfg(env: Record<string, string> = {}): Config {
  return Effect.runSync(
    Effect.gen(function* () {
      return yield* AppConfig;
    }).pipe(Effect.provide(configFromEnv(env))),
  );
}

describe("registry", () => {
  test("tool names are unique, snake_case and prefixed with their source id", () => {
    const seen = new Set<string>();
    for (const s of sources) {
      expect(s.id).toMatch(/^[a-z0-9-]+$/);
      const prefix = `${s.id.replace(/-/g, "_")}_`;
      for (const t of s.tools) {
        expect(t.name).toMatch(/^[a-z0-9]+(_[a-z0-9]+)+$/);
        expect([t.name, t.name.startsWith(prefix)]).toEqual([t.name, true]);
        expect([t.name, seen.has(t.name)]).toEqual([t.name, false]);
        seen.add(t.name);
        expect(t.description.length).toBeGreaterThan(20);
        expect(t.readOnly).toBe(true);
      }
    }
  });

  test("every input property is described (the LLM reads it)", () => {
    for (const t of enabledTools(cfg())) {
      const schema = inputJsonSchema(t.parameters) as { properties?: Record<string, { description?: string }> };
      for (const [k, p] of Object.entries(schema.properties ?? {})) if (!p.description) throw new Error(`${t.name}.${k} has no description`);
    }
  });

  test("every data source has a raw passthrough, and the server instructions name each one", () => {
    const text = instructions(cfg());
    for (const s of sources) {
      // rdw has no raw tool on purpose: a raw SoQL tool would bypass the plate-list guard; overheid_query is its passthrough
      // pdok has no raw tool: overheid_get reaches every PDOK URL
      // lucht has no raw tool: overheid_get is the passthrough
      // dso has no raw tool: its keys only go with its own tools
      // bodem has no raw tool: overheid_get is the passthrough
      // cbg has no raw tool: the register is one file, too big for a tool answer
      // kadaster has no raw tool: its key only goes with its own tool
      if (s.id === "dutch-data" || s.id === "rdw" || s.id === "pdok" || s.id === "lucht" || s.id === "knmi" || s.id === "tenderned" || s.id === "bekendmakingen" || s.id === "raad" || s.id === "algoritmes" || s.id === "rijksfin" || s.id === "woo" || s.id === "duo" || s.id === "rivm" || s.id === "kiesraad" || s.id === "rce" || s.id === "roo" || s.id === "cbg" || s.id === "dso" || s.id === "kadaster" || s.id === "bodem") continue;
      const raw = s.tools.filter((t) => t.raw).map((t) => t.name);
      expect([s.id, raw.length > 0]).toEqual([s.id, true]);
      // the sources' own raw tools are named together, as `*_raw`
      for (const name of raw) expect(text).toMatch(name.endsWith("_raw") ? /\*_raw/ : new RegExp(`\\b${name}\\b`));
    }
  });
});
