import { describe, expect, test } from "bun:test";
import { pickEdition } from "../../../src/sources/rivm/edition.ts";
import { matches } from "../../../src/sources/rivm/match.ts";
import { pickPeriod } from "../../../src/sources/rivm/periods.ts";
import { rank } from "../../../src/sources/rivm/rank.ts";
import lists from "../../fixtures/rivm/lists.json";

describe("rank", () => {
  const rows = [9, 7, 7, 5, 5, 5].map((value, i) => ({ code: `GM000${i}`, value }));

  test("equal values share a rank; a tie at the cut-off is counted", () => {
    const r = rank(rows, 4, true);
    expect(r.top.map((t) => t.rang)).toEqual([1, 2, 2, 4]);
    expect(r.tied).toBe(2);
    expect(rank(rows, 3, true).tied).toBe(0);
  });
});

describe("pickPeriod", () => {
  const four = ["2019G400", "2020G400", "2021G400"];

  test("a year takes the newest four-year period that holds it", () => {
    expect(pickPeriod(four, 2022)).toBe("2021G400");
  });

  test("a span must be one of the periods", () => {
    expect(pickPeriod(four, "2020-2023")).toBe("2020G400");
    expect(typeof pickPeriod(four, "2020-2021")).toBe("object");
  });
});

describe("aliases name codes and titles the live lists have", () => {
  const causes = (lists.causes_detailed as [string, string][]).map(([key, title]) => ({ key, title }));

  test("every code list title matches itself once", () => {
    for (const c of causes) expect(matches(causes, c.title).map((m) => m.key)).toEqual([c.key]);
  });
});

describe("pickEdition", () => {
  test("says when no catalog title matches and the known table answers", () => {
    expect(pickEdition([{ Identifier: "1", Title: "Iets anders" }], "health")).toEqual({ id: "50150NED", fallback: true });
    expect(pickEdition([{ Identifier: "50200NED", Title: "Gezondheid per wijk en buurt; 2026 (indeling 2026)" }], "health")).toEqual({ id: "50200NED", indeling: "2026" });
  });
});
