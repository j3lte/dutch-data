/** layers: the described logs of one drilling object. */
import { describe, expect, test } from "bun:test";
import { chooseLog, humanise, mergeLayers, parseLogs, type Layer } from "../../../src/sources/bodem/layers.ts";
import { fixture } from "./helpers.ts";

const layer = (vanM: number, totM: number, materiaal: string | null = "zand", toevoegingen: string | null = null): Layer => ({ vanM, totM, materiaal, toevoegingen });

describe("humanise", () => {
  test.each([
    ["sterkZandigeKlei", "sterk zandige klei"],
    ["middelgrof200tot300um", "middelgrof 200 tot 300 um"],
    ["zwakGrindigZand", "zwak grindig zand"],
    ["veen", "veen"],
    ["plantenrestenNietHoutigWeinig", "plantenresten niet houtig weinig"],
  ])("%s", (code, want) => expect(humanise(code)).toBe(want));
});

describe("mergeLayers", () => {
  test("only touching layers that are equal in every column", () => {
    const merged = mergeLayers([layer(0, 1), layer(1, 2), layer(2, 3, "klei"), layer(3, 4, "klei", "schelpen"), layer(5, 6, "klei", "schelpen")]);
    expect(merged).toEqual([layer(0, 2), layer(2, 3, "klei"), layer(3, 4, "klei", "schelpen"), layer(5, 6, "klei", "schelpen")]);
  });

  test("unnamed equal layers merge too, and layers come sorted by depth", () => {
    expect(mergeLayers([layer(1, 2, null), layer(0, 1, null)])).toEqual([layer(0, 2, null)]);
  });
});

describe("parseLogs", () => {
  test("BHR-GT: one log, NEN 5104 names with additions", () => {
    const [log, ...rest] = parseLogs(fixture("object-bhrgt.xml"));
    expect(rest).toHaveLength(0);
    expect(log?.beschrijving).toBe("onbekend");
    expect(log?.layers).toHaveLength(10);
    expect(log?.layers[0]).toEqual({ vanM: 0, totM: 0.3, materiaal: "zwak siltig zand", toevoegingen: "zwak humeus; niet grindig; zandmediaan middelgrof 200 tot 300 um; plantenresten niet houtig weinig" });
    // no soil name, only "geen" as tertiary constituent: nothing to say
    expect(log?.layers[5]).toEqual({ vanM: 1.95, totM: 2, materiaal: null, toevoegingen: null });
    expect(log?.layers[2]?.toevoegingen).toBe("zwak humeus; niet grindig; puin; plantenresten houtig weinig");
  });

  test("BHR-P: the standard soil name of the layer components", () => {
    const [log] = parseLogs(fixture("object-bhrp.xml"));
    expect(log?.beschrijving).toBe("veld");
    expect(log?.layers.map((l) => [l.vanM, l.totM, l.materiaal])).toEqual([
      [0, 0.25, "matig zandige klei"],
      [0.25, 1.1, "matig zandige klei"],
      [1.1, 1.5, "matig siltig zand"],
    ]);
    expect(log?.layers[0]?.toevoegingen).toBe("matig humeus");
    expect(log?.layers[2]?.toevoegingen).toBe("zwak humeus; zandmediaan 155 um");
  });

  test("BHR-G: the chunk soil type is not the name", () => {
    const [log] = parseLogs(fixture("object-bhrg.xml"));
    expect(log?.beschrijving).toBe("lab");
    expect(log?.layers).toHaveLength(7);
    expect(log?.layers[2]?.materiaal).toBe("zwak siltig zand");
  });

  test("a layer of another kind of peat is another layer", () => {
    const peat = (from: number, to: number, type = "") => `<layer><upperBoundary>${from}</upperBoundary><lowerBoundary>${to}</lowerBoundary><soilNameNEN5104>veenNietGespecificeerd</soilNameNEN5104>${type}</layer>`;
    const [log] = parseLogs(`<descriptiveBoreholeLog>${peat(0.4, 0.6)}${peat(0.6, 2.3, "<peatType>bosveen</peatType>")}</descriptiveBoreholeLog>`);
    expect(mergeLayers(log?.layers ?? []).map((l) => [l.vanM, l.totM, l.toevoegingen])).toEqual([
      [0.4, 0.6, null],
      [0.6, 2.3, "veensoort bosveen"],
    ]);
  });

  test("two logs are read apart: no layer of one is in the other", () => {
    const logs = parseLogs(fixture("object-two-logs.xml"));
    expect(logs.map((l) => [l.beschrijving, l.layers.length])).toEqual([
      ["veld", 15],
      ["lab", 4],
    ]);
    expect(logs[0]?.layers[0]).toEqual({ vanM: 0, totM: 0.05, materiaal: null, toevoegingen: "bijzonder materiaal: wegverhardingsmateriaal" });
  });

  test("an object without a log has none", () => {
    expect(parseLogs("<dispatchDocument><BHR_GT_O/></dispatchDocument>")).toEqual([]);
  });
});

describe("chooseLog", () => {
  // recomputing the best log's thickness for every other log takes minutes here
  test("sums each log once", () => {
    const layer: Layer = { vanM: 0, totM: 1, materiaal: null, toevoegingen: null };
    const big = { beschrijving: "veld", layers: Array.from({ length: 200_000 }, () => layer) };
    const small = Array.from({ length: 50_000 }, () => ({ beschrijving: "lab", layers: [layer] }));
    expect(chooseLog([big, ...small]).log).toBe(big);
  });

  test("the log with the largest summed thickness, gaps not counted", () => {
    const veld = { beschrijving: "veld", layers: [layer(0, 1), layer(9, 10)] };
    const lab = { beschrijving: "lab", layers: [layer(0, 3)] };
    expect(chooseLog([veld, lab])).toEqual({ log: lab, others: [veld] });
  });

  test("no logs, no choice", () => expect(chooseLog([])).toEqual({ log: undefined, others: [] }));
});
