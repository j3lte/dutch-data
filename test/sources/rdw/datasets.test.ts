import { describe, expect, test } from "bun:test";
import { DATASETS, datasetPage } from "../../../src/sources/rdw/datasets.ts";

describe("DATASETS", () => {
  const entries = Object.entries(DATASETS);

  test("pinned ids are Socrata 4x4 ids, unique", () => {
    for (const [, d] of entries) expect(d.id).toMatch(/^[a-z0-9]{4}-[a-z0-9]{4}$/);
    expect(new Set(entries.map(([, d]) => d.id)).size).toBe(entries.length);
  });

  test("every dataset lists unique lower-case column names", () => {
    for (const [key, d] of entries) {
      expect([key, d.kolommen.length > 0]).toEqual([key, true]);
      expect(new Set(d.kolommen).size).toBe(d.kolommen.length);
      for (const c of d.kolommen) expect(c).toMatch(/^[a-z0-9_]+$/);
    }
  });

  test("the pinned ids", () => {
    expect(DATASETS.voertuigen.id).toBe("m9d7-ebf2");
    expect(DATASETS.geometrie.id).toBe("nsk3-v9n7");
    expect(DATASETS.ingangen.id).toBe("c653-u9z2");
    expect(DATASETS.gps.id).toBe("k3dr-ge3w");
    expect(datasetPage("brandstof")).toBe("https://opendata.rdw.nl/d/8ys7-d773");
  });
});
