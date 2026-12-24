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
      titel: "Ontwerp Waterschapsverordening Hoogheemraadschap De Stichtse Rijnlanden 2024",
      soort: "Waterschapsverordening",
      eigenaar: "Hoogheemraadschap De Stichtse Rijnlanden",
      begin: "2023-08-31",
      einde: "2023-10-10",
      staat: "gesloten",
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
});
