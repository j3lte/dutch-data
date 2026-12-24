import { describe, expect, test } from "bun:test";
import { enabledTools } from "../../src/app/registry.ts";
import { loadConfig } from "../../src/core/config.ts";
import { lockedReason, withKeyedToolsShown } from "../../scripts/evals/keys.ts";

const names = (env: NodeJS.ProcessEnv) => enabledTools(loadConfig(env)).map((t) => t.name);

describe("withKeyedToolsShown", () => {
  test("shows the keyed tools without a key", () => {
    expect(names({})).not.toContain("dso_zoning");
    expect(names(withKeyedToolsShown({}))).toEqual(expect.arrayContaining(["dso_documents", "dso_rules", "dso_zoning", "dso_text"]));
  });

  test("keeps what KEYS_FROM_PROXY already named, once", () => {
    const listed = withKeyedToolsShown({ KEYS_FROM_PROXY: "DSO_API_KEY" }).KEYS_FROM_PROXY?.split(",") ?? [];
    expect(listed.filter((n) => n === "DSO_API_KEY")).toHaveLength(1);
  });
});

describe("lockedReason", () => {
  test("says which keys a task needs", () => {
    expect(lockedReason(["dso_zoning"], loadConfig({}))).toBe("needs DSO_PLANNEN_API_KEY in the environment");
    expect(lockedReason(["dso_documents"], loadConfig({}))).toContain("DSO_API_KEY or DSO_PLANNEN_API_KEY");
  });

  test("is silent when one expected tool can be called", () => {
    expect(lockedReason(["dso_zoning", "cbs_query"], loadConfig({}))).toBeUndefined();
    expect(lockedReason(["dso_zoning"], loadConfig({ DSO_PLANNEN_API_KEY: "x" }))).toBeUndefined();
  });
});
