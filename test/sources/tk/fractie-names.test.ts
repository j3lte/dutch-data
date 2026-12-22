// Offline: fractie notes under the vote spellings, one-member fracties and dates without seats.
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";

useSession();

const entity = (url: URL) => url.pathname.split("/").at(-1);
const d = (day: string) => `${day}T00:00:00+01:00`;

const ids = (n: number) => `${String(n).repeat(8)}-1111-1111-1111-111111111111`;
function fractie(n: number, Afkorting: string, NaamNL: string, start: string, end: string | null = null) {
  return { Id: ids(n), Afkorting, NaamNL, DatumActief: d(start), DatumInactief: end && d(end) };
}
const FRACTIES = [
  fractie(1, "Nieuw Sociaal Contract", "Nieuw Sociaal Contract", "2023-12-05", "2025-11-11"),
  fractie(2, "Groep Keijzer", "Groep Keijzer", "2026-02-24"),
  fractie(3, "50PLUS", "50PLUS", "2012-09-20", "2021-05-11"),
  fractie(4, "Fractie Den Haan", "Fractie Den Haan", "2021-05-10", "2023-12-05"),
  fractie(5, "GroenLinks-PvdA", "GroenLinks-PvdA", "2023-10-27", "2026-06-10"),
];
const seat = (n: number, persoon: string, van: string, tot: string | null = null) => ({ Persoon_Id: persoon, Van: d(van), TotEnMet: tot && d(tot), FractieZetel: { Fractie: { Id: ids(n) } } });
const SEATS = [seat(3, "h", "2017-03-23", "2021-05-09"), seat(4, "h", "2021-05-10", "2023-12-05")];

function history(url: URL) {
  if (entity(url) === "Fractie") return json({ value: FRACTIES });
  if (entity(url) === "FractieZetelPersoon") return json({ value: (url.searchParams.get("$filter") ?? "").includes("Fractie/Id in") ? SEATS : [] });
  if (entity(url) === "Zaak") return json({ "@odata.count": 0, value: [] });
  if (url.searchParams.has("$apply")) return json({ value: [{ Soort: "Voor", n: 1 }] });
  return json({ "@odata.count": 0, value: [] });
}

const noteOf = async (tool: string, input: Record<string, unknown>) => {
  mock((u) => history(new URL(u)));
  return ((await call(tool, input)) as { let_op?: string }).let_op;
};

describe("fractie period note", () => {
  test.each([
    ["NSC", "NSC: vanaf 2023-12-05"],
    ["Keijzer", "Keijzer: vanaf 2026-02-24"],
  ])("%s, as votes spell it", async (party, expected) => {
    expect(await noteOf("tk_voting_behaviour", { party, since: "2023-01-01" })).toContain(expected);
  });

  test("one member left is not a successor party", async () => {
    expect(await noteOf("tk_voting_behaviour", { party: "50PLUS", since: "2021-01-01", until: "2022-01-01" })).toContain("t/m 2021-05-11 (enige lid verder als Fractie Den Haan)");
    const to = await noteOf("tk_voting_behaviour", { party: "Fractie Den Haan", since: "2021-01-01", until: "2022-01-01" });
    expect(to).toContain("(het enige lid van 50PLUS ging hierin verder)");
    expect(to).not.toContain("voorganger");
  });

  test("listed fracties: one member going on is said so", async () => {
    mock((u) => (entity(new URL(u)) === "ZaakActor" ? json({ value: [{ FractieNaam: "50PLUS", n: 1 }] }) : history(new URL(u))));
    const r = (await call("tk_success_rate", { since: "2021-01-01", until: "2022-01-01" })) as { let_op?: string };
    expect(r.let_op).toContain("50PLUS t/m 2021-05-11, enige lid verder als Fractie Den Haan vanaf 2021-05-10");
  });

  test("tk_motions without since: the note's request does not wait for the moties", async () => {
    const asked = Promise.withResolvers<void>();
    mock((u) => {
      const url = new URL(u);
      if (entity(url) === "Fractie") asked.resolve();
      if (entity(url) === "Zaak") return asked.promise.then(() => json({ "@odata.count": 1, value: [{ Nummer: "2026Z1" }] }));
      return history(url);
    });
    expect(await call("tk_motions", { party: "50PLUS" })).toMatchObject({ getoond: 1 });
  });
});

describe("tk_composition without seats", () => {
  test("says when the fractie had them", async () => {
    mock((u) => history(new URL(u)));
    const r = (await call("tk_composition", { party: "NSC", date: "2022-01-01" })) as { zetels: number; let_op?: string };
    expect(r.zetels).toBe(0);
    expect((await noteOf("tk_composition", { party: "Nieuw Sociaal Contract", date: "2022-01-01" }))).toContain("2023-12-05 t/m 2025-11-11");
  });
});
