/** dso's drafts: whether one can still be responded to. */
import { describe, expect, test } from "bun:test";
import { toDraft, type DraftState } from "../../../src/sources/dso/drafts.ts";
import { fixture } from "./fixtures.ts";

const drafts = (fixture("drafts-utrecht") as { _embedded: { ontwerpregelingen: unknown[] } })._embedded.ontwerpregelingen;

function withSteps(begin?: string, einde?: string): unknown {
  const stappen = [
    ["Begin inzagetermijn", begin],
    ["Einde inzagetermijn", einde],
  ].flatMap(([waarde, voltooidOp]) => (voltooidOp ? [{ soortStap: { waarde }, voltooidOp }] : []));
  return { procedureverloop: { procedurestappen: stappen } };
}

describe("toDraft", () => {
  test("reads title, owner, id and the inzagetermijn", () => {
    expect(toDraft(drafts[0], "2026-12-24")).toEqual({
      id: "/akn/nl/act/ws0636/2023/000005Ontwerp",
      technischId: "_akn_nl_act_ws0636_2023_000005Ontwerp_akn_nl_bill_ws0636_2023_000005",
      expressionId: "/akn/nl/act/ws0636/2023/000005Ontwerp/nld@2023-08-29",
      ontwerpbesluit: "/akn/nl/bill/ws0636/2023/000005",
      titel: "Ontwerp Waterschapsverordening Hoogheemraadschap De Stichtse Rijnlanden 2024",
      soort: "Waterschapsverordening",
      eigenaar: "Hoogheemraadschap De Stichtse Rijnlanden",
      begin: "2023-08-31",
      einde: "2023-10-10",
      staat: "gesloten",
      publicatie: "https://identifier.overheid.nl/akn/nl/bill/ws0636/2023/000005",
    });
  });

  test("sorts the drafts of Utrecht by state", () => {
    const counts: Record<string, number> = {};
    for (const d of drafts) {
      const { staat } = toDraft(d, "2026-12-24");
      counts[staat] = (counts[staat] ?? 0) + 1;
    }
    expect(counts).toEqual({ gesloten: 19, "ter inzage": 12, "nog niet begonnen": 2, "termijn onbekend": 5 });
  });

  test.each([
    ["2026-12-01", "2026-12-24", "ter inzage"], // the end date still counts
    ["2026-12-24", "2027-01-31", "ter inzage"],
    ["2026-12-25", "2027-01-31", "nog niet begonnen"],
    ["2026-11-01", "2026-12-23", "gesloten"],
    ["2026-12-25", undefined, "nog niet begonnen"],
    ["2026-12-01", undefined, "termijn onbekend"],
    [undefined, "2026-12-23", "gesloten"],
    [undefined, "2027-01-31", "termijn onbekend"],
    [undefined, undefined, "termijn onbekend"],
    ["soon", "later", "termijn onbekend"],
  ])("%s to %s is %s", (begin, einde, staat) => {
    expect(toDraft(withSteps(begin, einde), "2026-12-24").staat).toBe(staat as DraftState);
  });

  test("gives the title of the ontwerpbesluit", () => {
    expect(toDraft(drafts[1], "2026-12-24").besluitTitel).toBe("Ontwerpbesluit Nationaal Programma Landelijk Gebied");
  });

  // made up: no fixture draft has two terms
  function withTerms(...terms: [string, string?][]): unknown {
    const stappen = terms.flatMap(([begin, einde]) => [
      { soortStap: { waarde: "Begin inzagetermijn" }, voltooidOp: begin },
      ...(einde ? [{ soortStap: { waarde: "Einde inzagetermijn" }, voltooidOp: einde }] : []),
    ]);
    return { procedureverloop: { procedurestappen: stappen } };
  }

  test.each<[string, [string, string?][], [string?, string?, DraftState?]]>([
    ["the latest term", [["2025-01-01", "2025-02-01"], ["2026-12-01", "2027-01-31"]], ["2026-12-01", "2027-01-31", "ter inzage"]],
    ["the latest term, listed first", [["2026-12-01", "2027-01-31"], ["2025-01-01", "2025-02-01"]], ["2026-12-01", "2027-01-31", "ter inzage"]],
    ["a latest term without an end", [["2025-01-01", "2025-02-01"], ["2026-12-01"]], ["2026-12-01", undefined, "termijn onbekend"]],
    ["a term that is open now before a later one", [["2026-12-01", "2026-12-31"], ["2027-02-01", "2027-03-01"]], ["2026-12-01", "2026-12-31", "ter inzage"]],
    ["a term that starts the day the one before ends", [["2026-12-01", "2026-12-15"], ["2026-12-15", "2027-01-31"]], ["2026-12-15", "2027-01-31", "ter inzage"]],
    ["the earlier term, open until the day the next begins", [["2026-12-01", "2026-12-24"], ["2026-12-24"]], ["2026-12-01", "2026-12-24", "ter inzage"]],
    ["the last end of one term", [["2026-12-01", "2026-12-20"], ["2026-12-01", "2027-01-31"]], ["2026-12-01", "2027-01-31", "ter inzage"]],
    ["no end for a term that only shares its start with the end before", [["2026-12-01", "2026-12-15"], ["2026-12-15"]], ["2026-12-15", undefined, "termijn onbekend"]],
    ["its own end only, not that of a later term", [["2025-01-01"], ["2026-12-01", "2027-01-31"]], ["2026-12-01", "2027-01-31", "ter inzage"]],
  ])("takes %s", (_name, terms, [begin, einde, staat]) => {
    const got = toDraft(withTerms(...terms), "2026-12-24");
    expect([got.begin, got.einde, got.staat]).toEqual([begin, einde, staat]);
  });
});

describe("publication link", () => {
  test("publicatieID is the link to the publication of the draft", () => {
    const [first] = (fixture("drafts-utrecht") as { _embedded: { ontwerpregelingen: unknown[] } })._embedded.ontwerpregelingen;
    expect(toDraft(first, "2026-12-24").publicatie).toBe("https://identifier.overheid.nl/akn/nl/bill/ws0636/2023/000005");
    expect(toDraft({ publicatieID: "not a link" }, "2026-12-24").publicatie).toBeUndefined();
  });
});
