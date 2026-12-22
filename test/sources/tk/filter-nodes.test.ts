// Offline: the widest $filter the tk tools send keeps the shape whose size was measured live.
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";

useSession();

const ID = "11111111-1111-1111-1111-111111111111";

const WIDEST_QUESTIONS =
  "Verwijderd eq false and Soort eq 'Schriftelijke vragen'" +
  " and Datum ge <date> and Datum lt <date>" +
  " and not Document/any(d: d/Verwijderd eq false and (startswith(d/Soort,'Antwoord schriftelijke vragen') or d/Soort eq 'Mededeling (intrekking schriftelijke vragen)'))" +
  " and ZaakActor/any(a: a/Verwijderd eq false and a/Rol eq 'Indiener' and a/Persoon_Id in (<id>) and a/FractieNaam eq 'VVD')" +
  " and ZaakActor/any(a: a/Verwijderd eq false and a/Rol eq 'Gericht aan' and (contains(tolower(a/Naam),'financiën') or contains(tolower(a/Functie),'financiën')))";

describe("tk_questions widest filter", () => {
  test("has the measured shape", async () => {
    const calls = mock((u) => json({ "@odata.count": 0, value: new URL(u).pathname.endsWith("/Persoon") ? [{ Id: ID }] : [] }));
    await call("tk_questions", { open: true, member: "jansen", party: "VVD", addressedTo: "financiën", since: "2025-01-01", until: "2025-12-31" });
    const sent = calls.map((c) => new URL(c.url)).find((u) => u.pathname.endsWith("/Zaak"));
    const shape = sent?.searchParams
      .get("$filter")
      ?.replaceAll(ID, "<id>")
      .replaceAll(/\d{4}-\d\d-\d\dT[\d:]+(Z|[+-]\d\d:\d\d)/g, "<date>");
    const why = "The widest tk_questions $filter changed: 93 of 100 nodes, measured live 2026-12-22; measure again";
    expect(shape, why).toBe(WIDEST_QUESTIONS);
  });
});
