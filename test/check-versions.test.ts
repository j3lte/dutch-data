import { describe, expect, test } from "bun:test";
import { setVersion, TARGETS, versions, versionsAgree } from "../scripts/check-versions.ts";

const [plugin, marketplace] = TARGETS;
if (!plugin || !marketplace) throw new Error("expected the plugin.json and marketplace.json targets");

const PLUGIN_JSON = `{
  "name": "dutch-data",
  "version": "0.1.0",
  "description": "x",
  "keywords": ["a", "b"]
}
`;

const MARKETPLACE_JSON = `{
  "name": "dutch-data",
  "owner": { "name": "J" },
  "plugins": [
    {
      "name": "dutch-data",
      "source": "./",
      "version": "0.1.0",
      "tags": ["netherlands"]
    }
  ]
}
`;

describe("setVersion", () => {
  test("plugin.json: only the version value changes, formatting and key order stay", () => {
    expect(setVersion(PLUGIN_JSON, plugin.read, "0.2.0")).toBe(PLUGIN_JSON.replace('"0.1.0"', '"0.2.0"'));
  });

  test("marketplace.json: the dutch-data plugin entry gets the version", () => {
    const next = setVersion(MARKETPLACE_JSON, marketplace.read, "1.0.0-rc.1");
    expect(next).toBe(MARKETPLACE_JSON.replace('"0.1.0"', '"1.0.0-rc.1"'));
    expect(marketplace.read(JSON.parse(next))).toBe("1.0.0-rc.1");
  });

  test("already in sync: the text is returned unchanged", () => {
    expect(setVersion(PLUGIN_JSON, plugin.read, "0.1.0")).toBe(PLUGIN_JSON);
  });

  test("fails rather than edit another field when the first version is not the plugin's", () => {
    const text = MARKETPLACE_JSON.replace('"owner"', '"metadata": { "version": "9.9.9" },\n  "owner"');
    expect(() => setVersion(text, marketplace.read, "0.2.0")).toThrow('no "version" field');
  });

  test("fails when there is no version field", () => {
    expect(() => setVersion('{ "name": "dutch-data" }', plugin.read, "0.2.0")).toThrow('no "version" field');
  });
});

describe("versionsAgree", () => {
  test.each([
    ["all equal", { a: "0.1.0", b: "0.1.0", c: "0.1.0" }, true],
    ["one differs", { a: "0.1.0", b: "0.1.1", c: "0.1.0" }, false],
    ["one missing", { a: "0.1.0", b: undefined, c: "0.1.0" }, false],
    ["all missing", { a: undefined, b: undefined }, false],
    ["nothing found", {}, false],
  ])("%s", (_label, found, ok) => {
    expect(versionsAgree(found)).toBe(ok);
  });
});

test("the repository's package.json, plugin.json and marketplace.json agree", () => {
  expect(versionsAgree(versions())).toBe(true);
});
