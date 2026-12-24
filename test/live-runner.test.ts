// The live runner's decisions that need no network.
import { describe, expect, test } from "bun:test";
import { loadConfig, type SourceEnvName } from "../src/core/config.ts";
import { skipReason, summary } from "./live/index.ts";

const NAME = "FAKE_API_KEY" as SourceEnvName;
const base = loadConfig({});

describe("skipReason", () => {
  test.each([
    ["a case without a key", undefined, base, undefined],
    ["key not set", NAME, base, "FAKE_API_KEY is not set"],
    ["key set", NAME, { ...base, sourceEnv: { [NAME]: "fake-key-0123456789" } }, undefined],
    ["key added by a proxy", NAME, { ...base, keysFromProxy: [NAME] }, undefined],
  ])("%s", (_name, needsKey, config, expected) => {
    expect(skipReason({ needsKey }, config)).toBe(expected);
  });
});

test("the summary counts the skipped cases", () => {
  expect(summary(3, 1, 2)).toBe("3 passed, 1 failed, 2 skipped (no key)");
});
