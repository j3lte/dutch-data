// Offline: how declared vergissingen are counted.
import { describe, expect, test } from "bun:test";
import { fractiePositions, mistakes } from "../../../src/sources/tk/analysis.ts";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";

useSession();

const entity = (url: URL) => url.pathname.split("/").at(-1);

const besluit = (soort: string, extra: object = {}) => ({ Soort: `Stemmen - ${soort}`, ...extra });

describe("vergissing", () => {
  const stem = (FractieNaam: string, Naam: string, extra: object = {}) => ({ FractieNaam, Naam, Soort: "Voor", ...extra });

  test("two members of one fractie in one roll call count twice", () => {
    const rows = [{ Soort: "Stemmen - aangenomen", Stemming: [stem("SGP", "a", { Vergissing: true }), stem("SGP", "b", { Vergissing: true })] }];
    expect(mistakes(fractiePositions(rows).besluiten, ["SGP"])).toBe(2);
  });

  test("tk_votes with vote: the column comes from the kept rows only", async () => {
    const rows = [
      { Id: "1", ...besluit("aangenomen"), Stemming: [{ FractieNaam: "SGP", Soort: "Voor", FractieGrootte: 3 }] },
      { Id: "2", ...besluit("aangenomen"), Stemming: [{ FractieNaam: "SGP", Soort: "Tegen", FractieGrootte: 3, Vergissing: true }] },
    ];
    mock((u) => (entity(new URL(u)) === "Besluit" ? json({ "@odata.count": 2, value: rows }) : json({ value: [] })));
    const r = (await call("tk_votes", { date: "2026-12-10", party: "SGP", vote: "Voor" })) as { items: object[] };
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).not.toHaveProperty("vergissing");
  });

  test("tk_voting_behaviour compareWith counts both fracties", async () => {
    mock((u) => {
      const url = new URL(u);
      const filter = url.searchParams.get("$filter") ?? "";
      if (filter.includes("Vergissing eq true")) return json({ "@odata.count": 2, value: [] });
      if (url.searchParams.has("$apply")) return json({ value: [{ Soort: "Voor", Vergissing: true, n: 1 }] });
      return json({ "@odata.count": 5, value: [] });
    });
    const r = (await call("tk_voting_behaviour", { party: "PVV", compareWith: "VVD", since: "2026-01-01", handRaiseOnly: true })) as { let_op?: string };
    expect(r.let_op).toContain("3 vergissingen");
  });
});
