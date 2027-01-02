// Offline: tools that return upstream rows keep their v4 output keys while the requests (and the mocked rows) are v5.
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";
import { entity } from "./tk-helpers.ts";

useSession();

describe("passthrough tools under their v4 keys", () => {
  test("tk_case: zaak, actors, documents and besluiten, entity-aware", async () => {
    mock((url) =>
      entity(url) === "Zaak"
        ? json({
            value: [
              {
                Id: "z1",
                Nummer: "2026Z1",
                Soort: "Motie",
                Datum: "2026-12-01T00:00:00+01:00",
                ZaakActor: [{ Naam: "A", FractieNaam: "SGP", Rol: "Indiener" }],
                // Document.Soort and Datum keep their names; Nummer/Ondernummer are the renamed ones
                Document: [{ Nummer: "2026D1", Soort: "Motie", Datum: "2026-12-01T00:00:00+01:00", Ondernummer: 3 }],
                // Besluit.Soort is the outcome (v4 BesluitSoort), Besluit.Tekst the vote type (v4 StemmingsSoort)
                Besluit: [{ Soort: "Stemmen - aangenomen", BesluitTekst: "Aangenomen.", Tekst: "Hoofdelijk" }],
                Activiteit: [{ Nummer: "2026A1", Soort: "Stemmingen", Datum: "2026-12-02T00:00:00+01:00", Status: "Uitgevoerd" }],
                GerelateerdNaar: [{ Nummer: "2026Z0", Soort: "Motie", Onderwerp: "O" }],
              },
            ],
          })
        : undefined,
    );
    expect(await call("tk_case", { zaak: "2026Z1" })).toEqual({
      Id: "z1",
      Nummer: "2026Z1",
      Soort: "Motie",
      GestartOp: "2026-12-01T00:00:00+01:00",
      ZaakActor: [{ ActorNaam: "A", ActorFractie: "SGP", Relatie: "Indiener" }],
      Document: [{ DocumentNummer: "2026D1", Soort: "Motie", Datum: "2026-12-01T00:00:00+01:00", Volgnummer: 3 }],
      Besluit: [{ BesluitSoort: "Stemmen - aangenomen", BesluitTekst: "Aangenomen.", StemmingsSoort: "Hoofdelijk", Datum: null }],
      Activiteit: [{ Nummer: "2026A1", Soort: "Stemmingen", Datum: "2026-12-02T00:00:00+01:00", Status: "Uitgevoerd" }],
      GerelateerdNaar: [{ Nummer: "2026Z0", Soort: "Motie", Onderwerp: "O" }],
    });
  });

  test("tk_case keeps the key order of the upstream row", async () => {
    mock(() => json({ value: [{ Id: "z1", Nummer: "2026Z1", Datum: "2026-12-01T00:00:00+01:00", Afgedaan: false }] }));
    expect(Object.keys((await call("tk_case", { zaak: "2026Z1" })) as object)).toEqual(["Id", "Nummer", "GestartOp", "Afgedaan"]);
  });

  test("tk_document: Document, DocumentActor, bijlagen (a Document too) and the zaak", async () => {
    mock(() =>
      json({
        value: [
          {
            Id: "d1",
            Nummer: "2026D1",
            Soort: "Motie",
            Datum: "2026-12-01T00:00:00+01:00",
            Ondernummer: 4,
            Kamer: "Tweede Kamer",
            DocumentActor: [{ Naam: "A", FractieNaam: "SGP", Rol: "Indiener" }],
            BijlageDocument: [{ Nummer: "2026D2", Onderwerp: "Bijlage" }],
            Zaak: [{ Nummer: "2026Z1", Soort: "Motie", Onderwerp: "O" }],
          },
        ],
      }),
    );
    expect(await call("tk_document", { document: "2026D1" })).toEqual({
      Id: "d1",
      DocumentNummer: "2026D1",
      Soort: "Motie",
      Datum: "2026-12-01T00:00:00+01:00",
      Volgnummer: 4,
      Organisatie: "Tweede Kamer",
      DocumentActor: [{ ActorNaam: "A", ActorFractie: "SGP", Relatie: "Indiener" }],
      BijlageDocument: [{ DocumentNummer: "2026D2", Onderwerp: "Bijlage" }],
      Zaak: [{ Nummer: "2026Z1", Soort: "Motie", Onderwerp: "O" }],
      resource: null,
    });
  });

  test("tk_dossier: the dossier row", async () => {
    mock((url) => (entity(url) === "Kamerstukdossier" ? json({ value: [{ Nummer: 36600, Toevoeging: "VII", AantalDocumenten: 120 }] }) : json({ "@odata.count": 0, value: [] })));
    const r = (await call("tk_dossier", { dossier: "36600-VII" })) as { dossier: unknown };
    expect(r.dossier).toEqual({ Nummer: 36600, Toevoeging: "VII", HoogsteVolgnummer: 120 });
  });

  test("tk_person details: onderwijs and nevenfuncties under their v4 keys", async () => {
    mock((url) =>
      entity(url) === "Persoon"
        ? json({
            value: [
              {
                Id: "p1",
                Roepnaam: "A",
                Achternaam: "B",
                PersoonOnderwijs: [{ OpleidingNL: "Rechten", Instelling: "UvA" }],
                PersoonNevenfunctie: [{ Omschrijving: "Bestuurslid", Soort: "Onbezoldigd" }],
                PersoonLoopbaan: [{ Functie: "Jurist", Van: "2000-01-01" }],
              },
            ],
          })
        : undefined,
    );
    const p = (await call("tk_person", { name: "b", details: true })) as Record<string, unknown>;
    expect(p.onderwijs).toEqual([{ OpleidingNl: "Rechten", Instelling: "UvA" }]);
    expect(p.nevenfuncties).toEqual([{ Omschrijving: "Bestuurslid", VergoedingSoort: "Onbezoldigd" }]);
    expect(p.loopbaan).toEqual([{ Functie: "Jurist", Van: "2000-01-01" }]);
  });
});
