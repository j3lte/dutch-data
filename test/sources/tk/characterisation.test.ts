// Characterisation of the chunked lists: the output of tk_votes and the questions stats for a fixed fixture, recorded
// from the code BEFORE calendar chunking (3f72ba0) in fixtures/chunking-golden.json. Chunking may change the requests,
// never the answer. Record again with `CAPTURE=1 bun test test/sources/tk/characterisation.test.ts`.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";
import { entity, param } from "./tk-helpers.ts";

useSession();

const GOLDEN = new URL("./fixtures/chunking-golden.json", import.meta.url);
const day = (i: number): string => new Date(Date.parse("2025-01-02T12:00:00Z") + i * 864e5).toISOString().slice(0, 10);

/** The server's side of a `<field> ge X and <field> lt Y` filter: does `at` (an instant) fall in it? */
function inRange(filter: string, field: string, at: number): boolean {
  const ge = new RegExp(`${field} ge (\\S+)`).exec(filter)?.[1];
  const lt = new RegExp(`${field} lt (\\S+)`).exec(filter)?.[1];
  return (!ge || at >= Date.parse(ge)) && (!lt || at < Date.parse(lt));
}

const STEMMEN = ["Voor", "Tegen"] as const;
// ~3 besluiten a week over 2025; some zaken are voted twice (aangehouden); month first/last days included
const BESLUITEN = Array.from({ length: 120 }, (_, i) => {
  const d = i < 4 ? ["2025-02-01", "2025-02-28", "2025-03-01", "2025-03-31"][i] : day(i * 3 - 12);
  const z = i % 7 === 6 ? i - 1 : i;
  return {
    d,
    row: {
      Id: `b${i}`,
      BesluitSoort: i % 5 === 0 ? "Stemmen - verworpen" : "Stemmen - aangenomen",
      StemmingsSoort: "Met handopsteken",
      Zaak: [{ Nummer: `2025Z${z}`, Soort: i % 3 ? "Motie" : "Amendement", Onderwerp: `Onderwerp ${z}` }],
      Stemming: [
        { Soort: STEMMEN[i % 2], ActorFractie: "PVV", FractieGrootte: 20, Vergissing: false },
        { Soort: STEMMEN[(i + 1) % 2], ActorFractie: "SGP", FractieGrootte: 3, Vergissing: false },
      ],
    },
  };
});

const FRACTIES = ["SGP", "PVV", "VVD", "D66"];
const ZAKEN = Array.from({ length: 150 }, (_, i) => {
  const start = (i < 3 ? ["2025-02-01", "2025-02-28", "2025-09-20"][i] : undefined) ?? day(i * 2 - 3);
  return {
    Nummer: `2025Z${i}`,
    GestartOp: `${start}T00:00:00${start >= "2025-03-30" && start < "2025-10-26" ? "+02:00" : "+01:00"}`,
    ZaakActor: [
      { ActorNaam: `Lid ${i % 9}`, ActorFractie: FRACTIES[i % 4], Relatie: "Indiener", Persoon_Id: `p${i % 9}` },
      { ActorNaam: "X", Functie: i % 3 ? "minister van Financiën" : "staatssecretaris van Justitie en Veiligheid", Relatie: "Gericht aan" },
    ],
    Document: [{ Soort: "Antwoord schriftelijke vragen", Datum: `${day(i * 2 + 9)}T00:00:00+01:00` }],
  };
});

function server(url: URL): Response | undefined {
  const f = param(url, "$filter");
  const e = entity(url);
  if (e === "Besluit") {
    const rows = BESLUITEN.filter((b) => inRange(f, "Agendapunt/Activiteit/Datum", Date.parse(`${b.d}T12:00:00Z`)));
    return param(url, "$top") === "0" ? json({ "@odata.count": rows.length, value: [] }) : json({ value: rows.map((b) => b.row) });
  }
  if (e === "Zaak") {
    const rows = ZAKEN.filter((z) => inRange(f, "GestartOp", Date.parse(z.GestartOp)));
    return param(url, "$top") === "0" ? json({ "@odata.count": rows.length, value: [] }) : json({ value: rows });
  }
  return undefined;
}

describe("chunked lists keep their answers", () => {
  test("tk_votes and the questions stats of a fixed fixture equal the recorded output", async () => {
    mock(server);
    const votes = await call("tk_votes", { since: "2025-02-10", until: "2025-11-20", party: "PVV", all: true });
    const stats = await call("tk_questions", { groupBy: "fractie", since: "2025-02-10", until: "2025-09-20", top: 10 });
    const lid = await call("tk_questions", { groupBy: "gerichtAan", since: "2025-01-01", until: "2025-12-31", top: 10 });
    const out = JSON.parse(JSON.stringify({ votes, stats, lid })) as unknown;
    if (process.env.CAPTURE) writeFileSync(GOLDEN, `${JSON.stringify(out, null, 1)}\n`);
    expect(out).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
  });
});
