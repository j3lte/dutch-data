// Offline: a declared vergissing reaches the vote rows and the per-fractie figures.
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";

useSession();

const rows = (mistake: boolean) => [
  { Soort: "Voor", FractieNaam: "PVV", FractieGrootte: 19, Vergissing: mistake },
  { Soort: "Tegen", FractieNaam: "SGP", FractieGrootte: 3, Vergissing: false },
];
const besluit = (id: string, mistake: boolean) => ({ Id: id, Soort: "Stemmen - aangenomen", Tekst: "Met handopsteken", Stemming: rows(mistake) });

function route(mistake: boolean) {
  return (u: string | URL) => {
    const url = new URL(u);
    if (url.pathname.endsWith("/Fractie")) return json({ value: [] });
    if (url.pathname.endsWith("/Stemming")) {
      const apply = url.searchParams.get("$apply") ?? "";
      expect(apply).toContain("groupby((Soort,Vergissing)");
      return json({ value: [{ Soort: "Voor", Vergissing: false, n: 4 }, ...(mistake ? [{ Soort: "Voor", Vergissing: true, n: 1 }] : [])] });
    }
    if (url.searchParams.get("$filter")?.includes("Hoofdelijk")) return json({ value: [] });
    if (url.searchParams.get("$top") === "0") return json({ "@odata.count": 2, value: [] });
    return json({ value: [besluit("b1", mistake), besluit("b2", false)] });
  };
}

const DAY = { since: "2026-12-10", until: "2026-12-10" };

describe("vergissing", () => {
  test("tk_votes rows carry it, as a column only when there is one", async () => {
    mock(route(true));
    const r = (await call("tk_votes", { date: "2026-12-10", party: "PVV" })) as { items: { vergissing?: string | null }[] };
    expect(r.items.map((i) => i.vergissing)).toEqual(["PVV", null]);
    mock(route(false));
    const none = (await call("tk_votes", { date: "2026-12-11" })) as { items: object[] };
    for (const i of none.items) expect(i).not.toHaveProperty("vergissing");
  });

  test("tk_voting_behaviour: counted as cast, with a note only when not zero", async () => {
    mock(route(true));
    const r = (await call("tk_voting_behaviour", { party: "PVV", ...DAY })) as { stemmen: Record<string, number>; let_op?: string };
    expect(r.stemmen).toEqual({ Voor: 5 });
    expect(r.let_op).toContain("1 vergissing");
    mock(route(false));
    expect(((await call("tk_voting_behaviour", { party: "PVV", since: "2026-12-09", until: "2026-12-09" })) as { let_op?: string }).let_op).toBeUndefined();
  });

  test("tk_agreement_matrix: a note with the count", async () => {
    mock(route(true));
    const r = (await call("tk_agreement_matrix", { ...DAY, table: true })) as { let_op?: string };
    expect(r.let_op).toContain("1 vergissing");
  });
});
