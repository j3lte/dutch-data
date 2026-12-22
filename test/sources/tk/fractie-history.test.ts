// Offline: the note about fracties that started or ended inside the asked period (merger, rename), over the tools.
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";

useSession();

const d = (day: string) => `${day}T00:00:00+01:00`;
function fractie(Id: string, Afkorting: string, start: string, end: string | null = null) {
  return { Id, Afkorting, NaamNL: Afkorting, DatumActief: d(start), DatumInactief: end && d(end) };
}
const GL_PVDA = "11111111-1111-1111-1111-111111111111";
const PRO = "22222222-2222-2222-2222-222222222222";
const PVV = "33333333-3333-3333-3333-333333333333";
const MARK = "44444444-4444-4444-4444-444444444444";
const FRACTIES = [
  fractie(GL_PVDA, "GroenLinks-PvdA", "2023-10-27", "2026-06-10"),
  fractie(PRO, "PRO", "2026-06-09"),
  fractie(PVV, "PVV", "2006-11-30"),
  fractie(MARK, "Groep Markuszower", "2026-01-20"),
];
function seat(fractieId: string, persoon: string, van: string, tot: string | null = null) {
  return { Persoon_Id: persoon, Van: d(van), TotEnMet: tot && d(tot), FractieZetel: { Fractie: { Id: fractieId } } };
}
const SEATS = [
  seat(GL_PVDA, "a", "2025-11-12", "2026-06-08"),
  seat(GL_PVDA, "b", "2025-11-12", "2026-06-08"),
  seat(PRO, "a", "2026-06-09"),
  seat(PRO, "b", "2026-06-09"),
];

function tk(url: URL) {
  if (url.pathname.endsWith("/Fractie")) return json({ value: FRACTIES });
  if (url.pathname.endsWith("/FractieZetelPersoon")) return json({ value: SEATS });
  if (url.pathname.endsWith("/ZaakActor"))
    return json({ value: [{ FractieNaam: "PRO", Naam: "x", n: 3 }, { FractieNaam: "GroenLinks-PvdA", n: 5 }] });
  if (url.pathname.endsWith("/Stemming")) return url.searchParams.has("$apply") ? json({ value: [{ Soort: "Voor", n: 2 }] }) : json({ "@odata.count": 0, value: [] });
  if (url.pathname.endsWith("/Zaak")) return json({ "@odata.count": 0, value: [] });
  return json({ value: [] });
}

async function note(name: string, input: Record<string, unknown>): Promise<string | undefined> {
  mock((u) => tk(new URL(u)));
  return ((await call(name, input)) as { let_op?: string }).let_op;
}

describe("fractie period note", () => {
  test("voting_behaviour: a fractie that started inside the period names its predecessor", async () => {
    const n = await note("tk_voting_behaviour", { party: "PRO", since: "2026-01-01" });
    expect(n).toContain("PRO: vanaf 2026-06-09 (voorganger GroenLinks-PvdA)");
  });

  test("voting_behaviour: a fractie that ended names its successor", async () => {
    const n = await note("tk_voting_behaviour", { party: "GroenLinks-PvdA", since: "2026-01-01" });
    expect(n).toContain("GroenLinks-PvdA: t/m 2026-06-10 (opvolger PRO)");
  });

  test("a split-off has no link: dates only", async () => {
    const n = await note("tk_voting_behaviour", { party: "Groep Markuszower", since: "2026-01-01" });
    expect(n).toContain("Groep Markuszower: vanaf 2026-01-20;");
    expect(n).not.toContain("voorganger");
  });

  test("a fractie that covers the period gets no note", async () => {
    expect(await note("tk_voting_behaviour", { party: "PVV", since: "2026-01-01" })).toBeUndefined();
  });

  test("motions and ranking with a party filter carry it", async () => {
    expect(await note("tk_motions", { party: "PRO", since: "2026-01-01" })).toContain("voorganger GroenLinks-PvdA");
    expect(await note("tk_ranking", { party: "PRO", since: "2026-01-01" })).toContain("voorganger GroenLinks-PvdA");
  });

  test("all fracties listed: only the linked pair", async () => {
    const n = await note("tk_success_rate", { since: "2026-01-01" });
    expect(n).toContain("GroenLinks-PvdA t/m 2026-06-10 → PRO vanaf 2026-06-09");
    expect(n).not.toContain("Markuszower");
  });

  test("a period before the change: no note", async () => {
    expect(await note("tk_success_rate", { since: "2025-01-01", until: "2025-03-01" })).toBeUndefined();
  });
});
