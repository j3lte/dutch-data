// Offline: output shape and upstream-error handling of the tk Effect tools not covered in effect-tools.test.ts.
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { json } from "../../support/effect.ts";
import { call, h, mock, outcome, useSession } from "./harness.ts";
import { entity, param } from "./tk-helpers.ts";

useSession();

/** Every tool below turns an upstream 503 into an isError result with the source's message, never a stack. */
const ERROR_CASES: [string, Record<string, unknown>][] = [
  ["tk_parties", {}],
  ["tk_register", { register: "reizen" }],
  ["tk_debate", { query: "2026A00692" }],
  ["tk_dissenters", { since: "2026-01-01" }],
  ["tk_ranking", {}],
];

describe("upstream error → isError", () => {
  test.each(ERROR_CASES)("%s", async (name, input) => {
    mock(() => new Response("boom", { status: 503 }));
    const res = await outcome(name, input);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("tk upstream error (HTTP 503)");
    expect(h.calls.length).toBeGreaterThan(0);
  });
});

describe("output shapes", () => {
  test("tk_parties: uniform rows; includeMembers adds voorzitter and sorted leden", async () => {
    const calls = mock(() =>
      json({
        value: [
          {
            Id: "f1",
            Afkorting: "SGP",
            NaamNL: "Staatkundig Gereformeerde Partij",
            AantalZetels: 3,
            DatumActief: "1922-01-01T00:00:00+01:00",
            DatumInactief: null,
            FractieZetel: [
              { FractieZetelPersoon: [{ Functie: "Lid", Persoon: { Roepnaam: "Diederik", Tussenvoegsel: "van", Achternaam: "Dijk" } }] },
              { FractieZetelPersoon: [{ Functie: "Fractievoorzitter", Persoon: { Roepnaam: "Chris", Achternaam: "Stoffer" } }] },
            ],
          },
          {
            Id: "f2",
            Afkorting: "Lid Keijzer",
            NaamNL: "Lid Keijzer",
            AantalZetels: 1,
            DatumActief: "2026-01-01T00:00:00+01:00",
            DatumInactief: null,
            FractieZetel: [],
          },
        ],
      }),
    );
    const rows = (await call("tk_parties", { includeMembers: true })) as Record<string, unknown>[];
    expect(rows[0]).toEqual({
      id: "f1",
      afkorting: "SGP",
      naam: "Staatkundig Gereformeerde Partij",
      zetels: 3,
      actief: "1922-01-01",
      inactief: null,
      voorzitter: "Chris Stoffer",
      leden: ["Chris Stoffer", "Diederik van Dijk"],
    });
    expect(Object.keys(rows[1] ?? {})).toEqual(Object.keys(rows[0] ?? {}));
    expect(param(new URL(calls[0]?.url ?? ""), "$filter")).toBe("Verwijderd eq false and DatumInactief eq null");
  });

  test("tk_register: ranking without member; reizen/geschenken with totaal/getoond", async () => {
    mock((url) => {
      if (param(url, "$apply")) return json({ value: [{ Persoon: { Roepnaam: "A", Achternaam: "B" }, n: 7 }] });
      if (entity(url) === "PersoonGeschenk")
        return json({ "@odata.count": 3, value: [{ Omschrijving: "Boek", Datum: "2026-05-01T00:00:00+02:00", Persoon: { Roepnaam: "A", Achternaam: "B" } }] });
      return undefined;
    });
    expect(await call("tk_register", { register: "nevenfuncties" })).toEqual([{ lid: "A B", actieveNevenfuncties: 7 }]);
    expect(await call("tk_register", { register: "geschenken", top: 1 })).toEqual({
      totaal: 3,
      getoond: 1,
      items: [{ lid: "A B", Omschrijving: "Boek", datum: "2026-05-01" }],
    });
  });

  test("tk_debate: deelnemers, bewindspersonen, afgemeld, agendapunten, zaken; nothing found → ToolInputError", async () => {
    mock((url) =>
      param(url, "$filter").includes("2026A00692")
        ? json({
            "@odata.count": 1,
            value: [
              {
                Nummer: "2026A00692",
                Soort: "Commissiedebat",
                Onderwerp: " Sociale media ",
                Datum: "2026-02-11T00:00:00+01:00",
                Status: "Uitgevoerd",
                Voortouwnaam: "DiZa",
                ActiviteitActor: [
                  { ActorNaam: "A", ActorFractie: "SGP", Relatie: "Deelnemer", Spreektijd: "4 minuten" },
                  { ActorNaam: "M", Relatie: "Bewindspersoon c.a.", Functie: "staatssecretaris" },
                  { ActorNaam: "Z", Relatie: "Afgemeld" },
                ],
                Agendapunt: [{ Onderwerp: "Brief" }],
                Zaak: [{ Nummer: "2026Z1", Soort: "Brief regering", Onderwerp: "Brief" }],
              },
            ],
          })
        : json({ "@odata.count": 0, value: [] }),
    );
    expect(await call("tk_debate", { query: "2026a00692" })).toEqual({
      totaal: 1,
      items: [
        {
          nummer: "2026A00692",
          soort: "Commissiedebat",
          onderwerp: "Sociale media",
          datum: "2026-02-11",
          status: "Uitgevoerd",
          voortouw: "DiZa",
          deelnemers: ["A (SGP) 4 minuten"],
          bewindspersonen: ["M, staatssecretaris"],
          afgemeld: ["Z"],
          agendapunten: ["Brief"],
          zaken: ["2026Z1 Brief regering: Brief"],
        },
      ],
    });
    await expect(call("tk_debate", { query: "nergens over" })).rejects.toThrow(/no activiteit matches/);
  });

  test("tk_dissenters: since, until and the afwijkers per zaak", async () => {
    mock(() =>
      json({
        value: [
          {
            BesluitSoort: "Stemmen - aangenomen",
            Zaak: [{ Nummer: "2026Z1", Onderwerp: "Wet" }],
            Stemming: [
              { ActorNaam: "A", ActorFractie: "JA21", Soort: "Voor" },
              { ActorNaam: "B", ActorFractie: "JA21", Soort: "Voor" },
              { ActorNaam: "C", ActorFractie: "JA21", Soort: "Tegen" },
            ],
          },
        ],
      }),
    );
    expect(await call("tk_dissenters", { since: "2026-01-01", until: "2026-06-30" })).toEqual({
      since: "2026-01-01",
      until: "2026-06-30",
      hoofdelijkeStemmingen: 1,
      metAfwijkers: 1,
      items: [
        { zaak: "2026Z1", onderwerp: "Wet", uitslag: "aangenomen", afwijkers: [{ naam: "C", fractie: "JA21", stem: "Tegen", fractieMeerderheid: "Voor" }] },
      ],
    });
    const open = (await call("tk_dissenters", { since: "2026-01-01" })) as Record<string, unknown>;
    expect(open.until).toBeNull();
  });

  test("tk_ranking: per lid and per fractie rows; filters and top go to the server", async () => {
    const calls = mock((url) =>
      param(url, "$apply").includes("groupby((ActorFractie)")
        ? json({ value: [{ ActorFractie: "PVV", n: 40 }] })
        : json({ value: [{ ActorNaam: "A", ActorFractie: "PVV", n: 12 }] }),
    );
    const lid = (await call("tk_ranking", { kind: "Schriftelijke vragen", party: "PVV", top: 3, since: "2026-01-01" })) as Record<string, unknown>;
    expect(lid).toEqual({ soort: "Schriftelijke vragen", relatie: "Indiener", since: "2026-01-01", items: [{ lid: "A", fractie: "PVV", aantal: 12 }] });
    const u = new URL(calls[0]?.url ?? "");
    expect(param(u, "$apply")).toContain("ActorFractie eq 'PVV'");
    expect(param(u, "$orderby")).toBe("n desc");
    expect(param(u, "$top")).toBe("3");
    const fr = (await call("tk_ranking", { per: "fractie", since: "2026-01-01" })) as { items: unknown[] };
    expect(fr.items).toEqual([{ fractie: "PVV", aantal: 40 }]);
  });
});
