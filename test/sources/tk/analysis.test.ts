// Offline: the pure vote analyses on small hand-made fixtures.
import { describe, expect, test } from "bun:test";
import {
  agreementMatrix,
  countBy,
  dissenters,
  finalBesluit,
  fractiePositions,
  fractieStanden,
  kamerstuk,
  matrixTable,
  mergeHoofdelijk,
  successRows,
  tally,
  zaakSummary,
  motionRows,
} from "../../../src/sources/tk/analysis.ts";
import type { Besluit, Zaak } from "../../../src/sources/tk/model.ts";

const handopsteken: Besluit = {
  Soort: "Stemmen - verworpen",
  Tekst: "Met handopsteken",
  Stemming: [
    { Soort: "Voor", FractieNaam: "PVV", FractieGrootte: 19 },
    { Soort: "Voor", FractieNaam: "SGP", FractieGrootte: 3 },
    { Soort: "Tegen", FractieNaam: "D66", FractieGrootte: 26, Vergissing: true },
    { Soort: "Tegen", FractieNaam: "VVD", FractieGrootte: 22 },
    { Soort: "Niet deelgenomen", FractieNaam: "Volt", FractieGrootte: 1 },
  ],
};

/** Hoofdelijk: one row per member. JA21 splits 2–1, SGP 1–1 (tie), PVV all voor. */
const hoofdelijk: Besluit = {
  Id: "h1",
  Soort: "Stemmen - aangenomen",
  Tekst: "Hoofdelijk",
  Zaak: [{ Nummer: "2026Z1", Onderwerp: " Motie over X " }],
  Stemming: [
    { Soort: "Voor", FractieNaam: "JA21", Naam: "A" },
    { Soort: "Voor", FractieNaam: "JA21", Naam: "B" },
    { Soort: "Tegen", FractieNaam: "JA21", Naam: "C" },
    { Soort: "Voor", FractieNaam: "SGP", Naam: "D" },
    { Soort: "Tegen", FractieNaam: "SGP", Naam: "E" },
    { Soort: "Voor", FractieNaam: "PVV", Naam: "F" },
    { Soort: "Voor", FractieNaam: "PVV", Naam: "G" },
    { Soort: "Niet deelgenomen", FractieNaam: "PVV", Naam: "H" },
  ],
};

describe("tally", () => {
  test("handopsteken weighs fractie size, lists sides, niet deelgenomen and vergissing", () => {
    expect(tally(handopsteken)).toEqual({
      besluit: "verworpen",
      datum: null,
      stemmingsSoort: "Met handopsteken",
      voor: 22,
      tegen: 48,
      voorFracties: ["PVV", "SGP"],
      tegenFracties: ["D66", "VVD"],
      verdeeld: null,
      nietDeelgenomen: ["Volt"],
      afwezigeLeden: null,
      vergissing: ["D66"],
    });
  });
  test("hoofdelijk counts members and lists them with perPersoon", () => {
    const t = tally(hoofdelijk, true);
    expect(t.voor).toBe(5);
    expect(t.tegen).toBe(2);
    expect(t.leden).toHaveLength(8);
    expect(t.leden?.[0]).toEqual({ naam: "A", fractie: "JA21", stem: "Voor" });
  });
  test("hoofdelijk: fracties by majority, split ones under verdeeld, absent members not as fracties", () => {
    const t = tally(hoofdelijk);
    // JA21 2–1 voor: only on the voor side; SGP 1–1: on neither side
    expect(t.voorFracties).toEqual(["JA21", "PVV"]);
    expect(t.tegenFracties).toEqual([]);
    expect(t.verdeeld).toEqual([
      { fractie: "JA21", voor: 2, tegen: 1 },
      { fractie: "SGP", voor: 1, tegen: 1 },
    ]);
    // PVV had one member absent but voted: not a fractie that did not take part
    expect(t.nietDeelgenomen).toBeNull();
    expect(t.afwezigeLeden).toEqual(["H (PVV)"]);
  });
  test("hoofdelijk: a fractie without any member present is niet deelgenomen; vergissing names the member", () => {
    const t = tally({
      Soort: "Stemmen - verworpen",
      Tekst: "Hoofdelijk",
      Stemming: [
        { Soort: "Voor", FractieNaam: "JA21", Naam: "A", Vergissing: true },
        { Soort: "Niet deelgenomen", FractieNaam: "Volt", Naam: "V" },
      ],
    });
    expect(t.nietDeelgenomen).toEqual(["Volt"]);
    expect(t.afwezigeLeden).toEqual(["V (Volt)"]);
    expect(t.vergissing).toEqual(["A (JA21)"]);
  });
  test("datum of the vote from Agendapunt/Activiteit", () => {
    expect(tally({ ...handopsteken, Agendapunt: { Activiteit: { Datum: "2024-12-12T20:35:00+01:00" } } }).datum).toBe("2024-12-12");
  });
  // v5 has Besluit.Tekst (the vote type) next to Besluit.BesluitTekst (the decision text) and Besluit.Soort (the outcome):
  // reading the wrong one would show "Aangenomen." as the vote type or "Hoofdelijk" as the outcome
  test("v5: vote type from Tekst and outcome from Soort, never from BesluitTekst", () => {
    const stemming = [{ Soort: "Voor", FractieNaam: "PVV", Naam: "A", Persoon_Id: "p1" }];
    const hoofd = tally({ Soort: "Stemmen - aangenomen", Tekst: "Hoofdelijk", BesluitTekst: "Aangenomen.", Stemming: stemming }, true);
    expect(hoofd.stemmingsSoort).toBe("Hoofdelijk");
    expect(hoofd.besluit).toBe("aangenomen");
    expect(hoofd.leden).toEqual([{ naam: "A", fractie: "PVV", stem: "Voor" }]);
    const hand = tally({ Soort: "Stemmen - verworpen", Tekst: "Met handopsteken", BesluitTekst: "Verworpen.", Stemming: [{ Soort: "Tegen", FractieNaam: "PVV", FractieGrootte: 3 }] });
    expect(hand.stemmingsSoort).toBe("Met handopsteken");
    expect(hand.besluit).toBe("verworpen");
    expect(hand.leden).toBeUndefined();
    // Tekst alone decides hoofdelijk: the decision text is no vote type
    expect(fractieStanden({ Soort: "Stemmen - aangenomen", BesluitTekst: "Hoofdelijk", Stemming: stemming }).get("PVV")?.positie).toBe("Voor");
    expect(fractieStanden({ Tekst: "Hoofdelijk", Stemming: [{ Soort: "Voor", FractieNaam: "PVV", FractieGrootte: 9 }] }).get("PVV")?.voor).toBe(1);
  });
  test("no vote rows: same keys, nulls", () => {
    const t = tally({ Soort: "Stemmen - aangehouden", Tekst: null }, true);
    expect(t).toEqual({
      besluit: "aangehouden",
      datum: null,
      stemmingsSoort: null,
      voor: null,
      tegen: null,
      voorFracties: null,
      tegenFracties: null,
      verdeeld: null,
      nietDeelgenomen: null,
      afwezigeLeden: null,
      vergissing: null,
      leden: null,
    });
    expect(Object.keys(tally(handopsteken, true)).sort()).toEqual(Object.keys(t).sort());
    expect(Object.keys(tally(hoofdelijk, true)).sort()).toEqual(Object.keys(t).sort());
  });
});

describe("fractieStanden", () => {
  test("hoofdelijk: majority of present members, tie verdeeld, nobody present niet deelgenomen", () => {
    const m = fractieStanden({
      Tekst: "Hoofdelijk",
      Stemming: [
        ...(hoofdelijk.Stemming ?? []),
        { Soort: "Niet deelgenomen", FractieNaam: "Volt", Naam: "V" },
      ],
    });
    expect(m.get("JA21")).toEqual({ voor: 2, tegen: 1, afwezig: 0, positie: "Voor" });
    expect(m.get("SGP")?.positie).toBe("verdeeld");
    expect(m.get("PVV")).toEqual({ voor: 2, tegen: 0, afwezig: 1, positie: "Voor" });
    expect(m.get("Volt")).toEqual({ voor: 0, tegen: 0, afwezig: 1, positie: "Niet deelgenomen" });
  });
  test("handopsteken: the fractie's own row", () => {
    const m = fractieStanden(handopsteken);
    expect(m.get("D66")?.positie).toBe("Tegen");
    expect(m.get("Volt")?.positie).toBe("Niet deelgenomen");
    expect(m.get("PVV")?.voor).toBe(19);
  });
  test("forced hoofdelijk for rows selected without Tekst", () => {
    const { Tekst: _s, ...rows } = hoofdelijk;
    expect(fractieStanden(rows, true).get("SGP")?.positie).toBe("verdeeld");
  });
});

describe("finalBesluit", () => {
  // newest first, as the expand orders them
  const uitstel = { Soort: "Stemmen - uitstellen" };
  const verworpen = { Soort: "Stemmen - verworpen" };
  const aangehouden = { Soort: "Stemmen - aangehouden" };
  test.each([
    ["latest final outcome", [verworpen, uitstel], "Stemmen - verworpen"],
    ["a later uitstellen does not override an earlier vote", [uitstel, verworpen], "Stemmen - verworpen"],
    ["newest of two finals", [verworpen, aangehouden], "Stemmen - verworpen"],
    ["only postponements: the newest", [uitstel, { Soort: "Stemmen" }], "Stemmen - uitstellen"],
  ])("%s", (_name, rows, want) => {
    expect(finalBesluit(rows)?.Soort).toBe(want);
  });
  test("none", () => expect(finalBesluit([])).toBeUndefined());
});

describe("zaakSummary", () => {
  const zaak: Zaak = {
    Nummer: "2026Z26558",
    Soort: "Motie",
    Datum: "2026-11-26T00:00:00+01:00",
    Onderwerp: "Motie over stikstof ",
    ZaakActor: [
      { Naam: "T. ten Hove", FractieNaam: "Groep Markuszower", Rol: "Indiener" },
      { Naam: "C.A.M. van der Plas", FractieNaam: "BBB", Rol: "Medeindiener" },
      { Naam: "LVVN", FractieNaam: null, Rol: "Voortouwcommissie" },
    ],
    Kamerstukdossier: [{ Nummer: 37020, Toevoeging: "XIV" }],
    Document: [
      { Nummer: "2026D1", Soort: "Bijlage", Ondernummer: -1 },
      { Nummer: "2026D61434", Soort: "Motie", Ondernummer: 87 },
    ],
    Besluit: [handopsteken],
  };
  test("picks the zaak's own document and cites the kamerstuk", () => {
    const s = zaakSummary(zaak);
    expect(s.kamerstuk).toBe("37020-XIV nr. 87");
    expect(s.document).toBe("2026D61434");
    expect(s.datum).toBe("2026-11-26");
    expect(s.onderwerp).toBe("Motie over stikstof");
    expect(s.indieners).toEqual(["T. ten Hove (Groep Markuszower)"]);
    expect(s.medeindieners).toEqual(["C.A.M. van der Plas (BBB)"]);
    expect(s.stemmingen[0]?.besluit).toBe("verworpen");
  });
  test("an actor without fractie (minister) has no \"(null)\"", () => {
    const s = zaakSummary({ ...zaak, ZaakActor: [{ Naam: "M. Minister", FractieNaam: null, Rol: "Indiener" }] });
    expect(s.indieners).toEqual(["M. Minister"]);
  });
  test("no medeindieners → null; kamerstuk without volgnummer", () => {
    const s = zaakSummary({ ...zaak, ZaakActor: [], Document: [] });
    expect(s.medeindieners).toBeNull();
    expect(s.kamerstuk).toBe("37020-XIV");
    expect(kamerstuk({ Nummer: 36600, Toevoeging: null }, 12)).toBe("36600 nr. 12");
    expect(kamerstuk(undefined, 12)).toBeNull();
  });
});

describe("hoofdelijk as fractie positions", () => {
  test("majority per fractie, ties left out and counted", () => {
    const d = fractiePositions([hoofdelijk]);
    expect(d.besluiten[0]?.Stemming).toEqual([
      { FractieNaam: "JA21", Soort: "Voor" },
      { FractieNaam: "SGP", Soort: "verdeeld" },
      { FractieNaam: "PVV", Soort: "Voor" },
    ]);
    expect(d.gesplitst).toEqual({ SGP: 1 });
  });
  test("a fractie with no member present is Niet deelgenomen", () => {
    const d = fractiePositions([{ ...hoofdelijk, Stemming: [{ Soort: "Niet deelgenomen", FractieNaam: "Volt", Naam: "V" }] }]);
    expect(d.besluiten[0]?.Stemming).toEqual([{ FractieNaam: "Volt", Soort: "Niet deelgenomen" }]);
  });
  test("mergeHoofdelijk adds counts and agreement", () => {
    const d = fractiePositions([hoofdelijk]);
    const stemmen: Record<string, number> = { Voor: 10 };
    expect(mergeHoofdelijk(d.besluiten, "JA21", "PVV", stemmen)).toEqual({ gezamenlijk: 1, gelijk: 1 });
    expect(stemmen).toEqual({ Voor: 11 });
    const sgp: Record<string, number> = {};
    expect(mergeHoofdelijk(d.besluiten, "SGP", "PVV", sgp)).toEqual({ gezamenlijk: 0, gelijk: 0 });
    expect(sgp).toEqual({}); // a tie is no vote
  });
  test("mergeHoofdelijk compares fractie names case-insensitively", () => {
    const d = fractiePositions([hoofdelijk]);
    const exact: Record<string, number> = { Voor: 10 };
    const lower: Record<string, number> = { Voor: 10 };
    expect(mergeHoofdelijk(d.besluiten, "ja21", "pvv", lower)).toEqual(mergeHoofdelijk(d.besluiten, "JA21", "PVV", exact));
    expect(lower).toEqual(exact);
  });
});

describe("agreement matrix", () => {
  const rows = [
    handopsteken,
    {
      Soort: "Stemmen - aangenomen",
      Stemming: [
        { Soort: "Voor", FractieNaam: "PVV" },
        { Soort: "Tegen", FractieNaam: "SGP" },
        { Soort: "Voor", FractieNaam: "D66" },
        { Soort: "Voor", FractieNaam: "VVD" },
      ],
    },
    { Soort: "Stemmen - aangehouden", Stemming: [{ Soort: "Voor", FractieNaam: "PVV" }] },
  ];
  test("pairwise agreement and with-result %", () => {
    const m = agreementMatrix(rows);
    expect(m.stemmingen).toBe(3);
    expect(m.fracties).toEqual(["D66", "PVV", "SGP", "VVD", "Volt"]);
    // PVV: voted on 2 decided besluiten, with the result on 1 (verworpen: PVV voor) and 1 (aangenomen: voor)
    expect(m.metUitslagMee.PVV).toBe(50);
    expect(m.metUitslagMee.D66).toBe(100);
    expect(m.aantal.PVV).toBe(2);
    expect(m.overeenstemming.PVV?.SGP).toBe(50);
    expect(m.overeenstemming.SGP?.PVV).toBe(50);
    expect(m.overeenstemming.D66?.VVD).toBe(100);
    expect(m.overeenstemming.PVV?.D66).toBe(50);
    expect(m.overeenstemming.Volt).toEqual({ D66: null, PVV: null, SGP: null, VVD: null }); // niet deelgenomen is no vote
    expect(m.fracties.at(-1)).toBe("Volt"); // listed last: no counted votes
  });
  test("participation: niet deelgenomen over the besluiten the fractie had a row in", () => {
    const m = agreementMatrix(rows);
    expect(m.deelname.Volt).toEqual({ mogelijk: 1, nietDeelgenomen: 1, nietDeelgenomenPct: 100 });
    expect(m.deelname.PVV).toEqual({ mogelijk: 3, nietDeelgenomen: 0, nietDeelgenomenPct: 0 });
    expect(m.deelname.D66).toEqual({ mogelijk: 2, nietDeelgenomen: 0, nietDeelgenomenPct: 0 });
  });
  test("participation: a split handopsteken fractie counts once; hoofdelijk tie took part", () => {
    const split = {
      Soort: "Stemmen - aangenomen",
      Stemming: [
        { Soort: "Voor", FractieNaam: "JA21" },
        { Soort: "Tegen", FractieNaam: "JA21" },
        { Soort: "Niet deelgenomen", FractieNaam: "Volt" },
      ],
    };
    const m = agreementMatrix([split, ...fractiePositions([hoofdelijk]).besluiten]);
    expect(m.deelname.JA21).toEqual({ mogelijk: 2, nietDeelgenomen: 0, nietDeelgenomenPct: 0 });
    expect(m.deelname.SGP).toEqual({ mogelijk: 1, nietDeelgenomen: 0, nietDeelgenomenPct: 0 });
    expect(m.overeenstemming.SGP).toEqual({ JA21: null, PVV: null, Volt: null }); // verdeeld is no vote
  });
  test("derived hoofdelijk positions change agreement only through their Voor/Tegen rows", () => {
    const derived = fractiePositions([hoofdelijk, { ...hoofdelijk, Stemming: [{ Soort: "Niet deelgenomen", FractieNaam: "Volt", Naam: "V" }] }]).besluiten;
    const votesOnly = derived.map((b) => ({ ...b, Stemming: b.Stemming.filter((r) => r.Soort === "Voor" || r.Soort === "Tegen") }));
    const a = agreementMatrix(rows.concat(derived));
    const b = agreementMatrix(rows.concat(votesOnly));
    expect(a.fracties).toEqual(b.fracties);
    expect(a.overeenstemming).toEqual(b.overeenstemming);
    expect(a.metUitslagMee).toEqual(b.metUitslagMee);
    expect(a.deelname.SGP).not.toEqual(b.deelname.SGP); // only participation sees the tie
  });
  test("parties restricts participation too, hoofdelijk Niet deelgenomen included", () => {
    const derived = fractiePositions([{ ...hoofdelijk, Stemming: [...(hoofdelijk.Stemming ?? []), { Soort: "Niet deelgenomen", FractieNaam: "Volt", Naam: "V" }] }]).besluiten;
    const m = agreementMatrix(rows.concat(derived), new Set(["Volt", "PVV"]));
    expect(m.fracties).toEqual(["PVV", "Volt"]);
    expect(Object.keys(m.deelname)).toEqual(["PVV", "Volt"]);
    expect(m.deelname.Volt).toEqual({ mogelijk: 2, nietDeelgenomen: 2, nietDeelgenomenPct: 100 });
    expect(m.deelname.PVV).toEqual({ mogelijk: 4, nietDeelgenomen: 0, nietDeelgenomenPct: 0 });
    expect(m.overeenstemming).toEqual({ PVV: { Volt: null }, Volt: { PVV: null } });
  });
  test("only restricts the fracties", () => {
    const m = agreementMatrix(rows, new Set(["PVV", "SGP"]));
    expect(m.fracties).toEqual(["PVV", "SGP"]);
    expect(Object.keys(m.overeenstemming.PVV ?? {})).toEqual(["SGP"]);
    expect(Object.keys(m.deelname)).toEqual(["PVV", "SGP"]);
  });
  test("table rows are uniform", () => {
    const t = matrixTable(agreementMatrix(rows));
    expect(t).toHaveLength(5);
    const keys = Object.keys(t[0] ?? {});
    expect(keys).toEqual(["fractie", "metUitslagMee", "n", "mogelijk", "nietDeelgenomen", "nietDeelgenomenPct", "D66", "PVV", "SGP", "VVD", "Volt"]);
    for (const r of t) expect(Object.keys(r)).toEqual(keys);
    expect(t[1]?.PVV).toBe(100);
    expect(t[4]).toMatchObject({ mogelijk: 1, nietDeelgenomen: 1, nietDeelgenomenPct: 100 });
    expect(t[1]).toMatchObject({ mogelijk: 3, nietDeelgenomen: 0 });
  });
});

describe("dissenters", () => {
  test("members against their fractie majority; ties have none", () => {
    expect(dissenters([hoofdelijk, handopsteken])).toEqual([
      {
        zaak: "2026Z1",
        onderwerp: "Motie over X",
        uitslag: "aangenomen",
        afwijkers: [{ naam: "C", fractie: "JA21", stem: "Tegen", fractieMeerderheid: "Voor" }],
      },
    ]);
  });
});

describe("success rows and countBy", () => {
  test("joins all / aangenomen / verworpen per fractie", () => {
    const rows = successRows(
      [
        { FractieNaam: "SGP", n: 10 },
        { FractieNaam: "PVV", n: 20 },
      ],
      [{ FractieNaam: "SGP", n: 6 }],
      [
        { FractieNaam: "SGP", n: 2 },
        { FractieNaam: "PVV", n: 18 },
      ],
      false,
    );
    expect(rows).toEqual([
      { fractie: "PVV", ingediend: 20, aangenomen: 0, verworpen: 18, pctAangenomen: 0 },
      { fractie: "SGP", ingediend: 10, aangenomen: 6, verworpen: 2, pctAangenomen: 75 },
    ]);
  });
  test("per lid keys on name and fractie", () => {
    const rows = successRows(
      [
        { Naam: "A", FractieNaam: "X", n: 3 },
        { Naam: "A", FractieNaam: "Y", n: 1 },
      ],
      [{ Naam: "A", FractieNaam: "Y", n: 1 }],
      [],
      true,
    );
    expect(rows[0]).toEqual({ lid: "A", fractie: "X", ingediend: 3, aangenomen: 0, verworpen: 0, pctAangenomen: null });
    expect(rows[1]?.pctAangenomen).toBe(100);
  });
  test("countBy", () => {
    expect(countBy([{ u: "a" }, { u: "b" }, { u: "a" }, { u: null }], (x) => x.u)).toEqual({ a: 2, b: 1, "?": 1 });
  });
});

describe("motionRows: tk_motions items as a table", () => {
  const vote = { besluit: "aangenomen", datum: "2026-12-17", stemmingsSoort: "Met handopsteken", voor: 80, tegen: 70, voorFracties: ["SGP", "VVD"], tegenFracties: ["PVV"], verdeeld: null, nietDeelgenomen: null, afwezigeLeden: null, vergissing: null };
  const zaak = { nummer: "2026Z1", soort: "Motie", datum: "2026-12-01", onderwerp: "O", kamerstuk: "1 nr. 2", document: "2026D1", indieners: ["A (SGP)"], medeindieners: null, stemmingen: [vote] };

  test("one vote per zaak: flat columns, empty ones left out", () => {
    expect(motionRows([zaak])).toEqual([
      { nummer: "2026Z1", soort: "Motie", datum: "2026-12-01", onderwerp: "O", kamerstuk: "1 nr. 2", document: "2026D1", indieners: "A (SGP)", uitslag: "aangenomen", stemDatum: "2026-12-17", stemmingsSoort: "Met handopsteken", voor: 80, tegen: 70, voorFracties: "SGP, VVD", tegenFracties: "PVV" },
    ]);
  });

  test("more votes, splits and no vote keep every fact and one set of columns", () => {
    const eerder = { ...vote, besluit: "aangehouden", datum: "2026-11-01", stemmingsSoort: null, voor: null, tegen: null, voorFracties: null, tegenFracties: null };
    const split = { ...vote, stemmingsSoort: "Hoofdelijk", verdeeld: [{ fractie: "BBB", voor: 2, tegen: 1 }], afwezigeLeden: ["B (BBB)"] };
    const rows = motionRows([{ ...zaak, medeindieners: ["C (VVD)", "D (PVV)"], stemmingen: [eerder, split] }, { ...zaak, nummer: "2026Z2", stemmingen: [] }]);
    expect(rows[0]).toMatchObject({ medeindieners: "C (VVD); D (PVV)", eerder: "aangehouden 2026-11-01", stemmingsSoort: "Hoofdelijk", verdeeld: "BBB 2 voor/1 tegen", afwezigeLeden: "B (BBB)" });
    expect(rows[1]).toMatchObject({ nummer: "2026Z2", uitslag: null, eerder: null, verdeeld: null });
    expect(Object.keys(rows[1] ?? {})).toEqual(Object.keys(rows[0] ?? {}));
  });

  test("an earlier vote with figures keeps all of them", () => {
    const eerder = { ...vote, datum: "2026-11-01", stemmingsSoort: "Hoofdelijk", afwezigeLeden: ["B (BBB)"] };
    expect(motionRows([{ ...zaak, stemmingen: [eerder, vote] }])[0]?.eerder).toBe(
      "aangenomen 2026-11-01 (stemmingsSoort Hoofdelijk; voor 80; tegen 70; voorFracties SGP, VVD; tegenFracties PVV; afwezigeLeden B (BBB))",
    );
  });
});
