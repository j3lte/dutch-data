/** WFS request parameters (src/lib/wfs.ts). */
import { describe, expect, test } from "bun:test";
import { getFeatureParams } from "../../src/lib/wfs.ts";

describe("getFeatureParams", () => {
  test("WFS 2.0 GetFeature head, in URL order, a fresh object per call", () => {
    const p = getFeatureParams("wijkenbuurten:buurten");
    expect(Object.entries(p)).toEqual([
      ["service", "WFS"],
      ["version", "2.0.0"],
      ["request", "GetFeature"],
      ["typeNames", "wijkenbuurten:buurten"],
    ]);
    p.filter = "x";
    expect(getFeatureParams("a")).not.toHaveProperty("filter");
  });
  test("extra parameters follow the head", () => {
    const u = new URLSearchParams({ ...getFeatureParams("ns:laag"), outputFormat: "application/json", count: "1" });
    expect(u.toString()).toBe("service=WFS&version=2.0.0&request=GetFeature&typeNames=ns%3Alaag&outputFormat=application%2Fjson&count=1");
  });
});
