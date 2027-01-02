import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DISCLAIMER } from "../../src/app/disclaimer.ts";
import { Effect, Schema } from "effect";
import { CacheStore } from "../../src/core/cache/store.ts";
import { AppConfig, configFromEnv, SOURCE_ENV, type Config, type SourceEnvName } from "../../src/core/config.ts";
import { howToSetKey, requiredKeys, toolUsable } from "../../src/core/keys.ts";
import { defineTool, type Source } from "../../src/core/tool.ts";
import { checkSourceSelection, enabledSources, enabledTools, keysNotSet, makeMetaSource, metaSource, registerLimits, sources } from "../../src/app/registry.ts";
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

  test("dutch_data_sources says what it is for, and that it is no first step for data", () => {
    // measured wording (evals/FINDINGS.md, #178): run the routing evals again before changing it
    const description = metaSource.tools.find((t) => t.name === "dutch_data_sources")?.description ?? "";
    for (const part of ["never a first step", "API key", "overheid_route (when listed)"]) expect(description).toContain(part);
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
    expect(await budgets({})).toEqual({ cbs: 100, tk: 100, rechtspraak: 100, politie: 25, rws: 50, overheid: 50, ndw: 50, rdw: 50, pdok: 50, lucht: 20, knmi: 100, tenderned: 30, bekendmakingen: 50, raad: 50, algoritmes: 20, rijksfin: 50, woo: 50, duo: 50, wetten: 50, rivm: 50, kiesraad: 100, rce: 30, roo: 50, cbg: 30, dso: 200, kadaster: 10, bodem: 50 });
  });

  test("set: it overrides every source", async () => {
    const got = await budgets({ CACHE_MAX_MB: "7" });
    expect(Object.keys(got)).toHaveLength(27);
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
  test("the data sources in their README order, after the meta source", () => {
    expect(sources.map((s) => s.id)).toEqual(["dutch-data", "cbs", "politie", "tk", "rechtspraak", "wetten", "rws", "ndw", "rdw", "pdok", "lucht", "knmi", "tenderned", "bekendmakingen", "raad", "algoritmes", "rijksfin", "woo", "duo", "rivm", "kiesraad", "rce", "roo", "cbg", "dso", "kadaster", "bodem", "overheid"]);
  });

  test("every real data source states its licence", () => {
    const data = sources.filter((s) => s.id !== "dutch-data");
    expect(data).toHaveLength(27);
    for (const s of data) expect([s.id, (s.licence ?? "").length > 0]).toEqual([s.id, true]);
    expect(sources.find((s) => s.id === "dutch-data")?.licence).toBeUndefined();
  });

  test("every data source has at least one raw passthrough, hidden with RAW_TOOLS=false", () => {
    // rdw has no raw tool on purpose: a raw SoQL tool would bypass the plate-list guard (overheid_query is its passthrough)
    // pdok has no raw tool: overheid_get / overheid_query already reach every PDOK URL
    // dso and kadaster have no raw tool: their keys only go with their own tools
    // lucht, knmi, tenderned, bekendmakingen, raad, algoritmes, rijksfin, woo, duo, rivm, kiesraad, rce, roo, cbg and bodem have no raw tool: overheid_get is the passthrough
    for (const s of sources) if (s.id !== "dutch-data" && s.id !== "rdw" && s.id !== "pdok" && s.id !== "lucht" && s.id !== "knmi" && s.id !== "tenderned" && s.id !== "bekendmakingen" && s.id !== "raad" && s.id !== "algoritmes" && s.id !== "rijksfin" && s.id !== "woo" && s.id !== "duo" && s.id !== "rivm" && s.id !== "kiesraad" && s.id !== "rce" && s.id !== "roo" && s.id !== "cbg" && s.id !== "dso" && s.id !== "kadaster" && s.id !== "bodem") expect([s.id, s.tools.some((t) => t.raw)]).toEqual([s.id, true]);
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

/** Breaks of the `requiresOneOf` rules: a list of fewer than two names, an overlap with `requiresEnv`, a name without a `keys` entry. */
function oneOfProblems(list: readonly Source[]): string[] {
  return list.flatMap((s) =>
    s.tools.flatMap((t) => {
      const names = t.requiresOneOf;
      if (!names) return [];
      const listed = (s.keys ?? []).map((k) => k.name);
      return [
        ...(new Set(names).size < 2 ? [`${t.name}: fewer than two names`] : []),
        ...names.filter((n) => requiredKeys(s, t).includes(n)).map((n) => `${t.name}: ${n} is in requiresEnv too`),
        ...names.filter((n) => !listed.includes(n)).map((n) => `${t.name}: ${n} has no keys entry`),
      ];
    }),
  );
}

describe("tools that work with one of several keys", () => {
  const A = "FAKE_API_KEY" as SourceEnvName;
  const B = "OTHER_API_KEY" as SourceEnvName;
  const C = "THIRD_API_KEY" as SourceEnvName;
  const VALUE = "fake-key-0123456789";

  function key(name: SourceEnvName) {
    return { name, header: "x-api-key", hosts: ["keyed.example"], unlocks: `the ${name} tools`, request: `https://keyed.example/${name}` };
  }
  function entry(name: SourceEnvName) {
    return { name, unlocks: `the ${name} tools`, request: `https://keyed.example/${name}` };
  }

  const either = { ...tool("two_either"), requiresOneOf: [A, B] };
  const both = { ...tool("two_both"), requiresEnv: [C], requiresOneOf: [A, B] };
  const two = fake("two", { keys: [key(A), key(B), key(C)], tools: [either, both] });
  const list = [makeMetaSource([two]), two];

  function config(...set: SourceEnvName[]): Config {
    return { ...cfg(), sourceEnv: Object.fromEntries(set.map((name) => [name, VALUE])) };
  }
  function names(c: Config): string[] {
    return enabledTools(c, list).map((t) => t.name).filter((n) => n.startsWith("two"));
  }

  test("hidden only when no one of them is usable; requiresEnv still needs all", () => {
    expect(names(config())).toEqual([]);
    expect(names(config(B))).toEqual(["two_either"]);
    expect(names(config(C))).toEqual([]);
    expect(names(config(A, C))).toEqual(["two_either", "two_both"]);
    expect(names({ ...config(), keysFromProxy: [B] })).toEqual(["two_either"]);
  });

  test("keysNotSet: hidden tools under tools, weaker ones under partly, empty lists left out", () => {
    expect(keysNotSet(config(), two)).toEqual([
      { ...entry(A), tools: ["two_either", "two_both"] },
      { ...entry(B), tools: ["two_either", "two_both"] },
      { ...entry(C), tools: ["two_both"] },
    ]);
    expect(keysNotSet(config(A), two)).toEqual([
      { ...entry(B), partly: ["two_either"] },
      { ...entry(C), tools: ["two_both"] },
    ]);
    expect(keysNotSet(config(A, C), two)).toEqual([{ ...entry(B), partly: ["two_either", "two_both"] }]);
    expect(keysNotSet(config(A, B, C), two)).toEqual([]);
  });

  test("dutch_data_sources: partly and howToSetKey; details count a one-of name as required", async () => {
    const c = config(A, C);
    const t = enabledTools(c, list).find((x) => x.name === "dutch_data_sources");
    if (!t) throw new Error("missing meta tool");
    const out = (await runTest((t.handler({ details: true }) as Effect.Effect<any, never, any>).pipe(Effect.provideService(AppConfig, c)))) as any;
    expect(out.sources[0].keysNotSet).toEqual([{ ...entry(B), partly: ["two_either", "two_both"] }]);
    expect(out.sources[0].keys.map((k: any) => k.required)).toEqual([true, true, true]);
    expect(out.howToSetKey).toBe(howToSetKey(c));
  });

  test("the wiring rules hold on the real list, and the check sees a break", () => {
    expect(oneOfProblems(sources)).toEqual([]);
    const bad = fake("bad", { keys: [key(A)], tools: [{ ...tool("bad_one"), requiresOneOf: [A] }, { ...tool("bad_overlap"), requiresEnv: [A], requiresOneOf: [A, B] }] });
    expect(oneOfProblems([bad])).toEqual(["bad_one: fewer than two names", "bad_overlap: FAKE_API_KEY is in requiresEnv too", "bad_overlap: OTHER_API_KEY has no keys entry"]);
  });
});

describe("tools that need a key", () => {
  const NAME = "FAKE_API_KEY" as SourceEnvName;
  const OTHER = "OTHER_API_KEY" as SourceEnvName;
  const VALUE = "fake-key-0123456789";
  const BOTH = Object.fromEntries([NAME, OTHER].map((name) => [name, VALUE]));

  function key(name: SourceEnvName) {
    return { name, header: "x-api-key", hosts: ["keyed.example"], unlocks: `the ${name} tools`, request: `https://keyed.example/${name}` };
  }

  function needs(name: string, keys: SourceEnvName[], raw = false) {
    return { ...tool(name, raw), requiresEnv: keys };
  }

  const open = tool("keyed_open");
  const keyed = fake("keyed", { keys: [key(NAME), key(OTHER)], tools: [open, needs("keyed_locked", [NAME]), needs("keyed_raw", [NAME], true)] });
  const whole = fake("whole", { keys: [key(OTHER)], requiresEnv: [OTHER], tools: [tool("whole_get")] });
  const commandsOnly = fake("only", { keys: [key(NAME)], requiresEnv: [NAME], tools: [] });
  const list = [makeMetaSource([keyed, whole, commandsOnly]), keyed, whole, commandsOnly];

  function config(sourceEnv: Record<string, string> = {}, env: Record<string, string> = {}, over: Partial<Config> = {}): Config {
    return { ...cfg(env), sourceEnv, ...over };
  }

  function answer(c: Config, details = false): Promise<any> {
    const t = enabledTools(c, list).find((x) => x.name === "dutch_data_sources");
    if (!t) throw new Error("missing meta tool");
    return runTest((t.handler({ details }) as Effect.Effect<any, never, any>).pipe(Effect.provideService(AppConfig, c)));
  }

  function names(c: Config): string[] {
    return enabledTools(c, list).map((t) => t.name).filter((n) => !n.startsWith("dutch_data"));
  }

  test("requiredKeys: the source's and the tool's, without duplicates", () => {
    expect(requiredKeys(keyed)).toEqual([]);
    expect(requiredKeys(keyed, keyed.tools[1])).toEqual([NAME]);
    expect(requiredKeys(whole, needs("x", [OTHER, NAME]))).toEqual([OTHER, NAME]);
    expect(toolUsable(config(), keyed, open)).toBe(true);
    expect(toolUsable(config(), keyed, keyed.tools[1]!)).toBe(false);
  });

  test("without a key: only the tools that work, and only sources that have one", () => {
    expect(names(config())).toEqual(["keyed_open"]);
    expect(enabledSources(config(), list).map((s) => s.id)).toEqual(["dutch-data", "keyed"]);
  });

  test("a set key or one a proxy adds makes the tools usable", () => {
    const all = ["keyed_open", "keyed_locked", "keyed_raw", "whole_get"];
    expect(names(config(BOTH))).toEqual(all);
    expect(names(config({}, {}, { keysFromProxy: [NAME, OTHER] }))).toEqual(all);
    expect(enabledSources(config({ [NAME]: VALUE }), list).map((s) => s.id)).toEqual(["dutch-data", "keyed", "only"]);
  });

  test("a source with only raw tools left visible by none stays governed by its own keys", () => {
    const rawOnly = fake("rawonly", { keys: [key(NAME)], tools: [needs("rawonly_raw", [NAME], true)] });
    expect(enabledSources(config({}, { RAW_TOOLS: "false" }), [rawOnly]).map((s) => s.id)).toEqual(["rawonly"]);
    expect(enabledSources(config(), [rawOnly])).toEqual([]);
  });

  test("keysNotSet names the tools a key blocks, raw ones only with RAW_TOOLS", () => {
    expect(keysNotSet(config(), keyed)).toEqual([{ name: NAME, unlocks: `the ${NAME} tools`, request: `https://keyed.example/${NAME}`, tools: ["keyed_locked", "keyed_raw"] }]);
    expect(keysNotSet(config({}, { RAW_TOOLS: "false" }), keyed)[0]?.tools).toEqual(["keyed_locked"]);
    expect(keysNotSet(config(), whole)[0]?.tools).toEqual(["whole_get"]);
    expect(keysNotSet(config(), commandsOnly)).toEqual([{ name: NAME, unlocks: `the ${NAME} tools`, request: `https://keyed.example/${NAME}` }]);
    expect(keysNotSet(config({ [NAME]: VALUE }), keyed)).toEqual([]);
    // a key only hidden raw tools need is not worth a mention
    const hidden = fake("hidden", { keys: [key(NAME)], tools: [tool("hidden_get"), needs("hidden_raw", [NAME], true)] });
    expect(keysNotSet(config({}, { RAW_TOOLS: "false" }), hidden)).toEqual([]);
  });

  test("dutch_data_sources by default: usable tools, keysNotSet and one howToSetKey", async () => {
    const out = await answer(config());
    expect(Object.keys(out)).toEqual(["server", "sources", "howToSetKey", "disclaimer"]);
    expect(out.sources[0]).toEqual({ id: "keyed", description: "keyed data", enabled: true, keysNotSet: keysNotSet(config(), keyed), tools: ["keyed_open"] });
    expect(out.sources[1]).toEqual({ id: "whole", description: "whole data", enabled: false, keysNotSet: keysNotSet(config(), whole), tools: [] });
    expect(out.sources[2]).toMatchObject({ id: "only", enabled: false });
    expect(out.howToSetKey).toBe(howToSetKey(config()));
  });

  test("dutch_data_sources with every key: no keysNotSet, no howToSetKey", async () => {
    const out = await answer(config(BOTH));
    expect(Object.keys(out)).toEqual(["server", "sources", "disclaimer"]);
    expect(out.sources.some((s: any) => "keysNotSet" in s)).toBe(false);
  });

  test("dutch_data_sources: a source that SOURCES leaves out says nothing about setting its keys", async () => {
    const out = await answer(config({}, { SOURCES: "only" }));
    expect(out.sources[0]).toEqual({ id: "keyed", description: "keyed data", enabled: false, disabledBy: "SOURCES", tools: ["keyed_open"] });
    expect(out.sources[2].keysNotSet).toEqual(keysNotSet(config(), commandsOnly));
    const none = await answer(config({}, { SOURCES: "nothing" }));
    expect(none.sources.some((s: any) => "keysNotSet" in s)).toBe(false);
    expect("howToSetKey" in none).toBe(false);
    expect((await answer(config({}, { SOURCES: "nothing" }), true)).sources[0].keys).toHaveLength(2);
  });

  test("dutch_data_sources with details: every key of a source with its state", async () => {
    const out = await answer(config({ [NAME]: VALUE }, {}, { keysFromProxy: [OTHER] }), true);
    expect(out.sources[0].keys).toEqual([
      { name: NAME, state: "set", required: true, unlocks: `the ${NAME} tools`, request: `https://keyed.example/${NAME}` },
      { name: OTHER, state: "proxy", required: false, unlocks: `the ${OTHER} tools`, request: `https://keyed.example/${OTHER}` },
    ]);
    expect(out.sources[1].keys[0]).toMatchObject({ name: OTHER, state: "proxy", required: true });
    expect("keys" in (await answer(config(), true)).sources[1]).toBe(true);
    expect("optionalEnv" in out.sources[0]).toBe(false);
  });

  test("neither answer carries a key value", async () => {
    const c = config({ [NAME]: VALUE });
    for (const details of [false, true]) expect(JSON.stringify(await answer(c, details))).not.toContain("0123456789");
  });

  describe("the real list", () => {
    const data = sources.filter((s) => s.id !== "dutch-data");

    test("every required name has a keys entry", () => {
      for (const s of data) {
        const listed = (s.keys ?? []).map((k) => k.name);
        for (const t of [undefined, ...s.tools]) for (const name of requiredKeys(s, t)) expect([s.id, listed]).toEqual([s.id, expect.arrayContaining([name])]);
      }
    });

    test("keys: a name from SOURCE_ENV, bare host names, an https request page", () => {
      for (const k of data.flatMap((s) => s.keys ?? [])) {
        expect(SOURCE_ENV as readonly string[]).toContain(k.name);
        expect(k.hosts.length).toBeGreaterThan(0);
        for (const host of k.hosts) expect(host).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
        expect(k.request).toStartWith("https://");
      }
    });

    test("every SOURCE_ENV name belongs to exactly one source", () => {
      for (const name of SOURCE_ENV) expect([name, data.filter((s) => s.keys?.some((k) => k.name === name)).length]).toEqual([name, 1]);
    });
  });
});

/** Tools whose table may leave the server as a file. One word: "cbs_query". */
const EXPORTING: readonly string[] = ["cbs_query"];
const EXPORT_RULE =
  "exportsTable is never for a tool whose rows are about persons; the licence must allow passing the data on; the size of the table is checked before the fetch. A tool that keeps these rules is added to EXPORTING.";

describe("exportsTable", () => {
  test("only the listed tools may offer their table as a file", () => {
    const exporting = sources.flatMap((s) => s.tools.filter((t) => t.exportsTable).map((t) => t.name));
    expect(exporting, EXPORT_RULE).toEqual([...EXPORTING]);
  });

  test("no source gives itself the permission: the runner does", () => {
    const dir = join(import.meta.dir, "..", "..", "src", "sources");
    const naming = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && readFileSync(join(dir, f), "utf8").includes("ExportsTable"));
    expect(naming).toEqual([]);
  });
});
