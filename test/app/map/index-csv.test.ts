import { describe, expect, test } from "bun:test";
import { compactYears, expandYears, parseIndex } from "../../../src/app/map/index-csv.ts";

const U = "https://cartomap.github.io/nl";
const row = (regio: string, jaar: number | string) => `${regio},${jaar},${U}/wgs84/${regio}_${jaar}.geojson,${U}/rd/${regio}_${jaar}.geojson`;
const HEAD = "region,year,wgs84,rd";

describe("parseIndex", () => {
  test("good rows: years per type, sorted, once", () => {
    const m = parseIndex([HEAD, row("gemeente", 2025), row("gemeente", 2023), row("provincie", 2025), row("gemeente", 2024)].join("\n"));
    expect([...m.keys()].sort()).toEqual(["gemeente", "provincie"]);
    expect(m.get("gemeente")).toEqual([2023, 2024, 2025]);
  });

  test("digits in names: nuts1, postcode4", () => {
    const m = parseIndex([HEAD, row("nuts1", 2016), row("postcode4", 2024)].join("\n"));
    expect(m.get("nuts1")).toEqual([2016]);
    expect(m.get("postcode4")).toEqual([2024]);
  });

  test("duplicate rows count once", () => {
    const m = parseIndex([HEAD, row("wijk", 2020), row("wijk", 2020)].join("\n"));
    expect(m.get("wijk")).toEqual([2020]);
  });

  test("a bad row is skipped, the rest stays", () => {
    const lines = [
      HEAD,
      row("gemeente", 2025),
      "gemeente,twintig,x,y",
      "gemeente,2024",
      `gemeente,2023,${U}/wgs84/provincie_2023.geojson,${U}/rd/gemeente_2023.geojson`,
      `gemeente,2022,https://evil.example/nl/wgs84/gemeente_2022.geojson,${U}/rd/gemeente_2022.geojson`,
      `Gemeente!,2021,${U}/wgs84/Gemeente!_2021.geojson,${U}/rd/Gemeente!_2021.geojson`,
      "",
      row("provincie", 2025),
    ];
    const m = parseIndex(lines.join("\r\n"));
    expect(m.get("gemeente")).toEqual([2025]);
    expect(m.get("provincie")).toEqual([2025]);
    expect(m.size).toBe(2);
  });

  test("nothing usable: empty map", () => expect(parseIndex("<html>404</html>").size).toBe(0));
});

describe("years as a compact range", () => {
  const years = [2006, 2009, 2010, 2011, 2014, 2015, 2016, 2026];
  test("compact", () => expect(compactYears(years)).toBe("2006,2009-2011,2014-2016,2026"));
  test("a pair is not a range", () => expect(compactYears([2009, 2010])).toBe("2009,2010"));
  test("expand is the inverse", () => expect(expandYears("2006,2009-2011,2014-2016,2026")).toEqual([2006, 2009, 2010, 2011, 2014, 2015, 2016, 2026]));
  test("empty", () => {
    expect(compactYears([])).toBe("");
    expect(expandYears("")).toEqual([]);
  });
});
