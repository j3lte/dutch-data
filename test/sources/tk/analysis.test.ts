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
} from "../../../src/sources/tk/analysis.ts";
import type { Besluit, Zaak } from "../../../src/sources/tk/model.ts";

const handopsteken: Besluit = {
  BesluitSoort: "Stemmen - verworpen",
  StemmingsSoort: "Met handopsteken",
  Stemming: [
    { Soort: "Voor", ActorFractie: "PVV", FractieGrootte: 19 },
    { Soort: "Voor", ActorFractie: "SGP", FractieGrootte: 3 },
    { Soort: "Tegen", ActorFractie: "D66", FractieGrootte: 26, Vergissing: true },
    { Soort: "Tegen", ActorFractie: "VVD", FractieGrootte: 22 },
    { Soort: "Niet deelgenomen", ActorFractie: "Volt", FractieGrootte: 1 },
  ],
};

/** Hoofdelijk: one row per member. JA21 splits 2–1, SGP 1–1 (tie), PVV all voor. */
const hoofdelijk: Besluit = {
  Id: "h1",
  BesluitSoort: "Stemmen - aangenomen",
  StemmingsSoort: "Hoofdelijk",
  Zaak: [{ Nummer: "2026Z1", Onderwerp: " Motie over X " }],
  Stemming: [
    { Soort: "Voor", ActorFractie: "JA21", ActorNaam: "A" },
    { Soort: "Voor", ActorFractie: "JA21", ActorNaam: "B" },
    { Soort: "Tegen", ActorFractie: "JA21", ActorNaam: "C" },
    { Soort: "Voor", ActorFractie: "SGP", ActorNaam: "D" },
    { Soort: "Tegen", ActorFractie: "SGP", ActorNaam: "E" },
    { Soort: "Voor", ActorFractie: "PVV", ActorNaam: "F" },
    { Soort: "Voor", ActorFractie: "PVV", ActorNaam: "G" },
    { Soort: "Niet deelgenomen", ActorFractie: "PVV", ActorNaam: "H" },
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
      BesluitSoort: "Stemmen - verworpen",
      StemmingsSoort: "Hoofdelijk",
      Stemming: [
        { Soort: "Voor", ActorFractie: "JA21", ActorNaam: "A", Vergissing: true },
        { Soort: "Niet deelgenomen", ActorFractie: "Volt", ActorNaam: "V" },
      ],
    });
    expect(t.nietDeelgenomen).toEqual(["Volt"]);
    expect(t.afwezigeLeden).toEqual(["V (Volt)"]);
    expect(t.vergissing).toEqual(["A (JA21)"]);
  });
  test("datum of the vote from Agendapunt/Activiteit", () => {
    expect(tally({ ...handopsteken, Agendapunt: { Activiteit: { Datum: "2024-12-12T20:35:00+01:00" } } }).datum).toBe("2024-12-12");
  });
  test("no vote rows: same keys, nulls", () => {
    const t = tally({ BesluitSoort: "Stemmen - aangehouden", StemmingsSoort: null }, true);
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
      StemmingsSoort: "Hoofdelijk",
      Stemming: [
        ...(hoofdelijk.Stemming ?? []),
        { Soort: "Niet deelgenomen", ActorFractie: "Volt", ActorNaam: "V" },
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
  test("forced hoofdelijk for rows selected without StemmingsSoort", () => {
    const { StemmingsSoort: _s, ...rows } = hoofdelijk;
    expect(fractieStanden(rows, true).get("SGP")?.positie).toBe("verdeeld");
  });
});

describe("finalBesluit", () => {
  // newest first, as the expand orders them
  const uitstel = { BesluitSoort: "Stemmen - uitstellen" };
  const verworpen = { BesluitSoort: "Stemmen - verworpen" };
  const aangehouden = { BesluitSoort: "Stemmen - aangehouden" };
  test.each([
    ["latest final outcome", [verworpen, uitstel], "Stemmen - verworpen"],
    ["a later uitstellen does not override an earlier vote", [uitstel, verworpen], "Stemmen - verworpen"],
    ["newest of two finals", [verworpen, aangehouden], "Stemmen - verworpen"],
    ["only postponements: the newest", [uitstel, { BesluitSoort: "Stemmen" }], "Stemmen - uitstellen"],
  ])("%s", (_name, rows, want) => {
    expect(finalBesluit(rows)?.BesluitSoort).toBe(want);
  });
  test("none", () => expect(finalBesluit([])).toBeUndefined());
});

describe("zaakSummary", () => {
  const zaak: Zaak = {
    Nummer: "2026Z26558",
    Soort: "Motie",
    GestartOp: "2026-11-26T00:00:00+01:00",
    Onderwerp: "Motie over stikstof ",
    ZaakActor: [
      { ActorNaam: "T. ten Hove", ActorFractie: "Groep Markuszower", Relatie: "Indiener" },
      { ActorNaam: "C.A.M. van der Plas", ActorFractie: "BBB", Relatie: "Medeindiener" },
      { ActorNaam: "LVVN", ActorFractie: null, Relatie: "Voortouwcommissie" },
    ],
    Kamerstukdossier: [{ Nummer: 37020, Toevoeging: "XIV" }],
    Document: [
      { DocumentNummer: "2026D1", Soort: "Bijlage", Volgnummer: -1 },
      { DocumentNummer: "2026D61434", Soort: "Motie", Volgnummer: 87 },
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
    const s = zaakSummary({ ...zaak, ZaakActor: [{ ActorNaam: "M. Minister", ActorFractie: null, Relatie: "Indiener" }] });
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
      { ActorFractie: "JA21", Soort: "Voor" },
      { ActorFractie: "SGP", Soort: "verdeeld" },
      { ActorFractie: "PVV", Soort: "Voor" },
    ]);
    expect(d.gesplitst).toEqual({ SGP: 1 });
  });
  test("a fractie with no member present is Niet deelgenomen", () => {
    const d = fractiePositions([{ ...hoofdelijk, Stemming: [{ Soort: "Niet deelgenomen", ActorFractie: "Volt", ActorNaam: "V" }] }]);
    expect(d.besluiten[0]?.Stemming).toEqual([{ ActorFractie: "Volt", Soort: "Niet deelgenomen" }]);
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
});

describe("agreement matrix", () => {
  const rows = [
    handopsteken,
    {
      BesluitSoort: "Stemmen - aangenomen",
      Stemming: [
        { Soort: "Voor", ActorFractie: "PVV" },
        { Soort: "Tegen", ActorFractie: "SGP" },
        { Soort: "Voor", ActorFractie: "D66" },
        { Soort: "Voor", ActorFractie: "VVD" },
      ],
    },
    { BesluitSoort: "Stemmen - aangehouden", Stemming: [{ Soort: "Voor", ActorFractie: "PVV" }] },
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
      BesluitSoort: "Stemmen - aangenomen",
      Stemming: [
        { Soort: "Voor", ActorFractie: "JA21" },
        { Soort: "Tegen", ActorFractie: "JA21" },
        { Soort: "Niet deelgenomen", ActorFractie: "Volt" },
      ],
    };
    const m = agreementMatrix([split, ...fractiePositions([hoofdelijk]).besluiten]);
    expect(m.deelname.JA21).toEqual({ mogelijk: 2, nietDeelgenomen: 0, nietDeelgenomenPct: 0 });
    expect(m.deelname.SGP).toEqual({ mogelijk: 1, nietDeelgenomen: 0, nietDeelgenomenPct: 0 });
    expect(m.overeenstemming.SGP).toEqual({ JA21: null, PVV: null, Volt: null }); // verdeeld is no vote
  });
  test("derived hoofdelijk positions change agreement only through their Voor/Tegen rows", () => {
    const derived = fractiePositions([hoofdelijk, { ...hoofdelijk, Stemming: [{ Soort: "Niet deelgenomen", ActorFractie: "Volt", ActorNaam: "V" }] }]).besluiten;
    const votesOnly = derived.map((b) => ({ ...b, Stemming: b.Stemming.filter((r) => r.Soort === "Voor" || r.Soort === "Tegen") }));
    const a = agreementMatrix(rows.concat(derived));
    const b = agreementMatrix(rows.concat(votesOnly));
    expect(a.fracties).toEqual(b.fracties);
    expect(a.overeenstemming).toEqual(b.overeenstemming);
    expect(a.metUitslagMee).toEqual(b.metUitslagMee);
    expect(a.deelname.SGP).not.toEqual(b.deelname.SGP); // only participation sees the tie
  });
  test("parties restricts participation too, hoofdelijk Niet deelgenomen included", () => {
    const derived = fractiePositions([{ ...hoofdelijk, Stemming: [...(hoofdelijk.Stemming ?? []), { Soort: "Niet deelgenomen", ActorFractie: "Volt", ActorNaam: "V" }] }]).besluiten;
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
        { ActorFractie: "SGP", n: 10 },
        { ActorFractie: "PVV", n: 20 },
      ],
      [{ ActorFractie: "SGP", n: 6 }],
      [
        { ActorFractie: "SGP", n: 2 },
        { ActorFractie: "PVV", n: 18 },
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
        { ActorNaam: "A", ActorFractie: "X", n: 3 },
        { ActorNaam: "A", ActorFractie: "Y", n: 1 },
      ],
      [{ ActorNaam: "A", ActorFractie: "Y", n: 1 }],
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
