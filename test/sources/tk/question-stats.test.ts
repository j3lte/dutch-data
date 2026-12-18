// Offline: answer-time statistics of schriftelijke vragen (tk_questions groupBy) on hand-made zaken.
import { describe, expect, test } from "bun:test";
import type { Zaak } from "../../../src/sources/tk/model.ts";
import { answerState, censoredMedian, ministryKey, questionStats } from "../../../src/sources/tk/question-stats.ts";

const TODAY = "2026-12-18";

function zaak(nr: string, start: string, o: { antwoord?: string; uitstel?: boolean; ingetrokken?: boolean; aan?: string[]; fractie?: string; naam?: string } = {}): Zaak {
  return {
    Nummer: nr,
    GestartOp: `${start}T00:00:00+01:00`,
    ZaakActor: [
      { ActorNaam: o.naam ?? "A. Lid", ActorFractie: o.fractie ?? "SGP", Relatie: "Indiener" },
      { ActorNaam: "B. Mede", ActorFractie: "PVV", Relatie: "Medeindiener" },
      ...(o.aan ?? ["minister van Financiën"]).map((Functie) => ({ ActorNaam: "X", Functie, Relatie: "Gericht aan" })),
    ],
    Document: [
      ...(o.antwoord ? [{ Soort: "Antwoord schriftelijke vragen", Datum: `${o.antwoord}T00:00:00+01:00` }] : []),
      ...(o.uitstel ? [{ Soort: "Mededeling (uitstel antwoord)", Datum: `${start}T00:00:00+01:00` }] : []),
      ...(o.ingetrokken ? [{ Soort: "Mededeling (intrekking schriftelijke vragen)" }] : []),
    ],
  };
}

describe("ministryKey", () => {
  test("minister and staatssecretaris of one ministry share a key", () => {
    expect(ministryKey("minister van Justitie en Veiligheid")).toBe("Justitie en Veiligheid");
    expect(ministryKey("staatssecretaris van Justitie en Veiligheid")).toBe("Justitie en Veiligheid");
    expect(ministryKey("Minister van Financiën")).toBe("Financiën");
  });
  test("minister-president is Algemene Zaken; 'minister voor' keeps its portfolio; odd titles stay as they are", () => {
    expect(ministryKey("minister-president")).toBe("Algemene Zaken");
    expect(ministryKey("minister voor Buitenlandse Handel en Ontwikkelingshulp")).toBe("Buitenlandse Handel en Ontwikkelingshulp");
    expect(ministryKey("minister voor Asiel en Migratie")).toBe(ministryKey("minister van Asiel en Migratie"));
    expect(ministryKey("viceminister-president")).toBe("viceminister-president");
    expect(ministryKey(null, "P. Persoon")).toBe("P. Persoon");
    expect(ministryKey(undefined)).toBe("?");
  });
});

describe("answerState", () => {
  test("earliest answer date, uitstel and intrekking", () => {
    const s = answerState([
      { Soort: "Antwoord schriftelijke vragen (nader)", Datum: "2026-03-01T00:00:00+01:00" },
      { Soort: "Antwoord schriftelijke vragen", Datum: "2026-02-01T00:00:00+01:00" },
      { Soort: "Mededeling (uitstel antwoord)" },
    ]);
    expect(s).toEqual({ antwoord: "2026-02-01", uitstel: true, ingetrokken: false });
    expect(answerState([{ Soort: "Mededeling (intrekking schriftelijke vragen)" }])).toEqual({ antwoord: undefined, uitstel: false, ingetrokken: true });
    expect(answerState([{ Soort: "Antwoord schriftelijke vragen" }]).antwoord).toBeNull();
  });
});

describe("censoredMedian", () => {
  test("no open questions: the plain median", () => {
    expect(censoredMedian([5, 1, 3], [])).toBe(3);
    expect(censoredMedian([1, 2, 3, 10], [])).toBe(2.5);
    expect(censoredMedian([], [])).toBeNull();
  });
  test("open questions younger than the median cannot move it past an exact answer: still exact only when bounds agree", () => {
    // answered 1, 2, 3; one open for 100 days: median of 4 is between 2 and 3 (open ≥ 100 lies above) → exact 2.5
    expect(censoredMedian([1, 2, 3], [100])).toBe(2.5);
  });
  test("open questions that could move the median make it a lower bound", () => {
    // answered 30, 40; open 5 and 10 days: those may end anywhere ≥ 5 / ≥ 10 → median ≥ 20 (lower bound)
    expect(censoredMedian([30, 40], [5, 10])).toBe("≥20");
    // mostly open: the median is an open one → lower bound
    expect(censoredMedian([3], [50, 60])).toBe("≥50");
  });
});

describe("questionStats", () => {
  const zaken: Zaak[] = [
    zaak("Z1", "2026-01-01", { antwoord: "2026-01-11" }), // 10 days
    zaak("Z2", "2026-01-01", { antwoord: "2026-01-22" }), // 21 days: within
    zaak("Z3", "2026-01-01", { antwoord: "2026-03-02", uitstel: true }), // 60 days
    zaak("Z4", "2026-01-01", { uitstel: true }), // open, 351 days
    zaak("Z5", "2026-12-10"), // open, 8 days: undetermined for the 21-day share
    zaak("Z6", "2026-01-01", { ingetrokken: true }), // withdrawn: left out
    zaak("Z7", "2026-01-01", { antwoord: "2026-01-06", aan: ["minister van Justitie en Veiligheid", "staatssecretaris van Justitie en Veiligheid", "minister van Financiën"], fractie: "PVV", naam: "C. Ander" }),
  ];

  test("per ministry: counts, censored median, mean, 21-day share, uitstel, longest open", () => {
    const r = questionStats(zaken, "gerichtAan", TODAY);
    expect(r.ingetrokken).toBe(1);
    expect(r.vragen).toBe(6);
    const fin = r.groepen.find((g) => g.gerichtAan === "Financiën");
    expect(fin).toEqual({
      gerichtAan: "Financiën",
      n: 6,
      beantwoord: 4,
      open: 2,
      // answered 5, 10, 21, 60; open ≥ 8, ≥ 351 → bounds 15.5 / 40.5 differ → lower bound
      mediaanDagen: "≥15.5",
      gemDagen: 24,
      // denominator: 4 answered + Z4 (open > 21); Z5 (8 days open) undetermined
      pctBinnen21: 60,
      pctMetUitstel: 33.3,
      langstOpen: 351,
      langstOpenZaak: "Z4",
    });
    // one question to two JenV bewindspersonen counts once there
    const jenv = r.groepen.find((g) => g.gerichtAan === "Justitie en Veiligheid");
    expect(jenv).toMatchObject({ n: 1, beantwoord: 1, open: 0, mediaanDagen: 5, pctBinnen21: 100, langstOpen: null, langstOpenZaak: null });
    expect(r.groepen[0]?.gerichtAan).toBe("Financiën");
  });

  test("by fractie and lid: the indiener only, not medeindieners", () => {
    const f = questionStats(zaken, "fractie", TODAY);
    expect(f.groepen.map((g) => [g.fractie, g.n])).toEqual([
      ["SGP", 5],
      ["PVV", 1],
    ]);
    const l = questionStats(zaken, "lid", TODAY);
    expect(l.groepen.map((g) => g.lid)).toEqual(["A. Lid (SGP)", "C. Ander (PVV)"]);
  });

  test("rows are uniform", () => {
    const r = questionStats(zaken, "gerichtAan", TODAY);
    const keys = Object.keys(r.groepen[0] ?? {});
    for (const g of r.groepen) expect(Object.keys(g)).toEqual(keys);
  });
});
