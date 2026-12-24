import { describe, expect, test } from "bun:test";
import { DISCLAIMER } from "../../src/app/disclaimer.ts";
import { Effect, Schema } from "effect";
import { CacheStore } from "../../src/core/cache/store.ts";
import { AppConfig, configFromEnv, type Config } from "../../src/core/config.ts";
import { defineTool, type Source } from "../../src/core/tool.ts";
import { checkSourceSelection, enabledSources, enabledTools, makeMetaSource, metaSource, registerLimits, sources } from "../../src/app/registry.ts";
import { runTest } from "../support/effect.ts";

function cfg(env: Record<string, string> = {}): Config {
  return Effect.runSync(
    Effect.gen(function* () {
      return yield* AppConfig;
    }).pipe(Effect.provide(configFromEnv(env))),
  );
}

function tool(name: string, raw = false) {
  return defineTool({ name, description: "Fake.", parameters: Schema.Struct({}), readOnly: true, ...(raw ? { raw: true as const } : {}), handler: () => Effect.succeed({}) });
}

function fake(id: string, over: Partial<Source> = {}): Source {
  return { id, name: id.toUpperCase(), homepage: `https://${id}.example`, description: `${id} data`, defaultTtlSeconds: 60, tools: [tool(`${id}_get`), tool(`${id}_raw`, true)], ...over };
}

const data = [fake("cbs", { cacheMaxMb: 200 }), fake("tk"), fake("rechtspraak")];
const meta = makeMetaSource(data);
const all = [meta, ...data];

describe("registry", () => {
  test("the meta source comes first, with dutch_data_sources and dutch_data_map", () => {
    expect(sources[0]).toBe(metaSource);
    expect(metaSource.id).toBe("dutch-data");
    expect(metaSource.tools.map((t) => t.name)).toEqual(["dutch_data_sources", "dutch_data_map"]);
    expect(enabledTools(cfg()).map((t) => t.name)).toContain("dutch_data_sources");
  });

  test("RAW_TOOLS=false hides raw passthroughs", () => {
    expect(enabledTools(cfg(), all).map((t) => t.name)).toEqual(["dutch_data_sources", "dutch_data_map", "cbs_get", "cbs_raw", "tk_get", "tk_raw", "rechtspraak_get", "rechtspraak_raw"]);
    expect(enabledTools(cfg({ RAW_TOOLS: "false" }), all).map((t) => t.name)).toEqual(["dutch_data_sources", "dutch_data_map", "cbs_get", "tk_get", "rechtspraak_get"]);
  });

  test("SOURCES selects the named sources plus the meta source", () => {
    const c = cfg({ SOURCES: "cbs, TK" });
    expect(enabledSources(c, all).map((s) => s.id)).toEqual(["dutch-data", "cbs", "tk"]);
    expect(Effect.runSync(checkSourceSelection(c, data))).toBeUndefined();
  });

  test("all, * or empty selects everything", () => {
    for (const v of ["all", "*", ""]) expect(enabledSources(cfg({ SOURCES: v }), all).length).toBe(all.length);
  });

  test("unknown source id fails with ConfigError", () => {
    const exit = Effect.runSyncExit(checkSourceSelection(cfg({ SOURCES: "cbs,knmi" }), data));
    expect(JSON.stringify(exit)).toContain("SOURCES: unknown source knmi (known: cbs, tk, rechtspraak)");
    expect(JSON.stringify(exit)).toContain("ConfigError");
  });

  test("dutch_data_sources output shape", async () => {
    const t = enabledTools(cfg({ SOURCES: "cbs", RAW_TOOLS: "false" }), [meta, ...data]).find((x) => x.name === "dutch_data_sources");
    if (!t) throw new Error("missing meta tool");
    const out = (await runTest(t.handler({ details: true }) as Effect.Effect<any, never, any>, { env: { SOURCES: "cbs", RAW_TOOLS: "false" } })) as any;
    expect(out.server.name).toBe("dutch-data");
    expect(typeof out.server.version).toBe("string");
    expect(out.server.runtime).toMatch(/^(bun|node) /);
    expect(out.sources.map((s: any) => s.id)).toEqual(["cbs", "tk", "rechtspraak"]);
    expect(out.sources[0]).toEqual({ id: "cbs", name: "CBS", homepage: "https://cbs.example", description: "cbs data", enabled: true, tools: ["cbs_get"] });
    expect(out.sources[1]).toMatchObject({ id: "tk", enabled: false, disabledBy: "SOURCES" });
    expect(Array.isArray(out.cache)).toBe(true);
    expect(out.disclaimer).toBe(DISCLAIMER);
    expect(Object.keys(out).at(-1)).toBe("disclaimer");
  });

  test("dutch_data_sources by default: per source only id, description, enabled and tools, and no cache stats", async () => {
    const list = [fake("cbs", { licence: "CC BY 4.0", keys: [{ name: "CACHE_DIR" as never, header: "x-api-key", hosts: ["cbs.example"], unlocks: "nothing", request: "https://cbs.example" }] }), fake("tk")];
    const t = enabledTools(cfg({ SOURCES: "cbs", RAW_TOOLS: "false" }), [makeMetaSource(list), ...list]).find((x) => x.name === "dutch_data_sources");
    if (!t) throw new Error("missing meta tool");
    const out = (await runTest(t.handler({}) as Effect.Effect<any, never, any>, { env: { SOURCES: "cbs", RAW_TOOLS: "false" } })) as any;
    expect(Object.keys(out)).toEqual(["server", "sources", "disclaimer"]);
    expect(out.sources).toEqual([
      { id: "cbs", description: "cbs data", enabled: true, tools: ["cbs_get"] },
      { id: "tk", description: "tk data", enabled: false, disabledBy: "SOURCES", tools: ["tk_get"] },
    ]);
  });

  test("dutch_data_sources: licence and licenceUrl after homepage, only when the source sets them", async () => {
    const list = [fake("cbs", { licence: "CC BY 4.0", licenceUrl: "https://creativecommons.org/licenses/by/4.0/" }), fake("tk", { licence: "per dataset" }), fake("rechtspraak")];
    const t = enabledTools(cfg({ RAW_TOOLS: "false" }), [makeMetaSource(list), ...list]).find((x) => x.name === "dutch_data_sources");
    if (!t) throw new Error("missing meta tool");
    const out = (await runTest(t.handler({ details: true }) as Effect.Effect<any, never, any>, { env: { RAW_TOOLS: "false" } })) as any;
    const [cbs, tk, rp] = out.sources;
    expect(cbs.licence).toBe("CC BY 4.0");
    expect(cbs.licenceUrl).toBe("https://creativecommons.org/licenses/by/4.0/");
    expect(Object.keys(cbs).slice(0, 5)).toEqual(["id", "name", "homepage", "licence", "licenceUrl"]);
    expect(tk.licence).toBe("per dataset");
    expect("licenceUrl" in tk).toBe(false);
    expect("licence" in rp).toBe(false);
    expect("licenceUrl" in rp).toBe(false);
  });

  test("registerLimits sets each source's cacheMaxMb (default 50)", async () => {
    const stats = await runTest(
      Effect.gen(function* () {
        yield* registerLimits(all);
        const store = yield* CacheStore;
        return [...(yield* store.stats("cbs")), ...(yield* store.stats("tk"))];
      }),
    );
    expect(stats.map((s) => [s.source, s.maxMb])).toEqual([["cbs", 200], ["tk", 50]]);
  });

});

describe("CACHE_MAX_MB and the per-source budgets", () => {
  async function budgets(env: Record<string, string>): Promise<Record<string, number>> {
    return runTest(
      Effect.gen(function* () {
        yield* registerLimits();
        const store = yield* CacheStore;
        const out: Record<string, number> = {};
        for (const s of sources) if (s.id !== "dutch-data") for (const st of yield* store.stats(s.id)) out[st.source] = st.maxMb;
        return out;
      }),
      { env },
    );
  }

  test("unset: every source keeps its own default", async () => {
    expect(await budgets({})).toEqual({ cbs: 100, tk: 100, rechtspraak: 100, politie: 25, rws: 50, overheid: 50, ndw: 50, rdw: 50, pdok: 50, lucht: 20, knmi: 100, tenderned: 30, bekendmakingen: 50, raad: 50, algoritmes: 20, rijksfin: 50, woo: 50, duo: 50, wetten: 50, rivm: 50, kiesraad: 100, rce: 30, roo: 50, cbg: 30 });
  });

  test("set: it overrides every source", async () => {
    const got = await budgets({ CACHE_MAX_MB: "7" });
    expect(Object.keys(got)).toHaveLength(24);
    expect(Object.values(got).every((n) => n === 7)).toBe(true);
  });

  test("dutch_data_sources lists maxMb per cache entry, following the override", async () => {
    const cacheBlock = (env: Record<string, string>) =>
      runTest(
        Effect.gen(function* () {
          yield* registerLimits();
          // a source shows once it has a file
          yield* (yield* CacheStore).put("politie", { key: "k", body: "1", fetchedAt: 1, freshUntil: 2, staleUntil: 3 });
          const out = (yield* metaSource.tools[0]!.handler({ details: true })) as { cache: Array<{ source: string; maxMb: number }> };
          return out.cache.map((c) => [c.source, c.maxMb]);
        }),
        { env },
      );
    expect(await cacheBlock({})).toContainEqual(["politie", 25]);
    expect(await cacheBlock({ CACHE_MAX_MB: "9" })).toContainEqual(["politie", 9]);
  });
});

describe("the real registry (every data source since Task 23)", () => {
  test("the twenty-four data sources in their README order, after the meta source", () => {
    expect(sources.map((s) => s.id)).toEqual(["dutch-data", "cbs", "politie", "tk", "rechtspraak", "wetten", "rws", "ndw", "rdw", "pdok", "lucht", "knmi", "tenderned", "bekendmakingen", "raad", "algoritmes", "rijksfin", "woo", "duo", "rivm", "kiesraad", "rce", "roo", "cbg", "overheid"]);
  });

  test("every real data source states its licence", () => {
    const data = sources.filter((s) => s.id !== "dutch-data");
    expect(data).toHaveLength(24);
    for (const s of data) expect([s.id, (s.licence ?? "").length > 0]).toEqual([s.id, true]);
    expect(sources.find((s) => s.id === "dutch-data")?.licence).toBeUndefined();
  });

  test("every data source has at least one raw passthrough, hidden with RAW_TOOLS=false", () => {
    // rdw has no raw tool on purpose: a raw SoQL tool would bypass the plate-list guard (overheid_query is its passthrough)
    // pdok has no raw tool: overheid_get / overheid_query already reach every PDOK URL
    // lucht, knmi, tenderned, bekendmakingen, raad, algoritmes, rijksfin, woo, duo, rivm, kiesraad, rce, roo and cbg have no raw tool: overheid_get is the passthrough
    for (const s of sources) if (s.id !== "dutch-data" && s.id !== "rdw" && s.id !== "pdok" && s.id !== "lucht" && s.id !== "knmi" && s.id !== "tenderned" && s.id !== "bekendmakingen" && s.id !== "raad" && s.id !== "algoritmes" && s.id !== "rijksfin" && s.id !== "woo" && s.id !== "duo" && s.id !== "rivm" && s.id !== "kiesraad" && s.id !== "rce" && s.id !== "roo" && s.id !== "cbg") expect([s.id, s.tools.some((t) => t.raw)]).toEqual([s.id, true]);
    const all = enabledTools(cfg()).map((t) => t.name);
    const noRaw = enabledTools(cfg({ RAW_TOOLS: "false" })).map((t) => t.name);
    expect(all).toContain("tk_raw");
    expect(noRaw.length).toBeLessThan(all.length);
    for (const s of sources) for (const t of s.tools) if (t.raw) expect(noRaw).not.toContain(t.name);
  });

  test("SOURCES=tk enables tk and the meta source only", () => {
    const config = cfg({ SOURCES: " TK" });
    expect(enabledSources(config).map((s) => s.id)).toEqual(["dutch-data", "tk"]);
    for (const t of enabledTools(config)) expect(t.name).toMatch(/^(dutch_data|tk)_/);
    expect(Effect.runSync(Effect.exit(checkSourceSelection(config)))._tag).toBe("Success");
  });

  test("registerLimits gives tk's cache its 100 MB", async () => {
    const stats = await runTest(
      Effect.gen(function* () {
        yield* registerLimits();
        const store = yield* CacheStore;
        return yield* store.stats("tk");
      }),
    );
    expect(stats.map((s) => [s.source, s.maxMb])).toEqual([["tk", 100]]);
  });
});
