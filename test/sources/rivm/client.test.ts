import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { dataRows } from "../../../src/sources/rivm/client.ts";
import { pickEdition } from "../../../src/sources/rivm/edition.ts";
import { matches } from "../../../src/sources/rivm/match.ts";
import { periodKeys, periodLabel, pickPeriod } from "../../../src/sources/rivm/periods.ts";
import { rank } from "../../../src/sources/rivm/rank.ts";
import { drive, runTest, world } from "../../support/effect.ts";

const row = (Identifier: string, Title: string, Modified = "2026-01-01") => ({ Identifier, Title, Modified });

describe("edition", () => {
  test("the newest year in the title wins, then the last change", () => {
    const rows = [
      row("A", "Rijksvaccinatieprogramma; soort vaccinatie, regio (indeling 2025)", "2027-01-01"),
      row("B", "Rijksvaccinatieprogramma; soort vaccinatie, regio (indeling 2026)"),
    ];
    expect(pickEdition(rows, "vaccination")).toEqual({ id: "B", indeling: "2026" });
  });

  test("the yearly GGD indicator table is not the four-year one", () => {
    const rows = [row("X", "Sterfte indicatoren naar doodsoorzaak; GGD-regio, jaren 1996-2030")];
    expect(pickEdition(rows, "indicators")).toEqual({ id: "50154NED", fallback: true });
    expect(pickEdition(rows, "yearly")).toEqual({ id: "X" });
  });
});

describe("periods", () => {
  const keys = periodKeys([{ key: "2021G400" }, { key: "2024JJ00" }, { key: "2017G400" }], "four");

  test("labels and picks", () => {
    expect(keys).toEqual(["2017G400", "2021G400"]);
    expect(periodLabel("2021G400")).toBe("2021-2024");
    expect(pickPeriod(keys, undefined)).toBe("2021G400");
    expect(pickPeriod(keys, "2019")).toBe("2017G400");
    expect(pickPeriod(keys, "2021-2024")).toBe("2021G400");
    expect(String(pickPeriod(keys, "1990"))).toContain("no period");
  });
});

describe("match and rank", () => {
  test("code, title without numbering, then words", () => {
    const items = [{ key: "A", title: "2.1 Kwaadaardige nieuwvormingen" }, { key: "B", title: "2.1.5 Kwaadaardige nieuwvorming long" }];
    expect(matches(items, "kwaadaardige nieuwvormingen").map((i) => i.key)).toEqual(["A"]);
    expect(matches(items, "kwaadaardige long").map((i) => i.key)).toEqual(["B"]);
  });

  test("rank drops missing figures and counts them", () => {
    const r = rank([{ code: "a", value: 1 }, { code: "b", value: null }, { code: "c", value: 3 }], 5, true);
    expect(r).toEqual({ areas: 3, without: 1, tied: 0, top: [{ rang: 1, code: "c", value: 3 }, { rang: 2, code: "a", value: 1 }] });
  });
});

describe("a 500 that is the query's fault", () => {
  test.each([
    ["Could not find a property named 'Nope_1' on type 'Cbs.OData.TData'.", "Nope_1"],
    ["Please redefine your query so that it returns less than 10000 records.", "10 000 rows"],
  ])("is an input error without a retry: %s", async (body, message) => {
    const error = await runTest(drive(Effect.flip(dataRows("T", "x eq 'y'", ["A"]))), { clock: "test", route: () => new Response(body, { status: 500 }) });
    expect(error._tag).toBe("ToolInputError");
    expect(error.message).toContain(message);
    expect(world().calls).toHaveLength(1);
  });
});
