/** Matching Kamer activiteiten to Debat Direct segments, and speaker turns (src/sources/tk/video-match.ts). */
import { describe, expect, test } from "bun:test";
import type { DdDebate, DdEvent } from "../../../src/sources/tk/debatdirect.ts";
import { matchSegments, roomKey, roomOf, speakerTurns, type TkActivity, titleOverlap } from "../../../src/sources/tk/video-match.ts";

function dd(id: string, name: string, startedAt: string, endedAt: string, extra: Partial<DdDebate> = {}): DdDebate {
  return { id, name, slug: id, debateDate: startedAt.slice(0, 10), startedAt, endedAt, locationId: "plenaire-zaal", locationName: "Plenaire zaal", ...extra };
}

function activity(x: Partial<TkActivity>): TkActivity {
  return { nummer: "2026A1", onderwerp: "", soort: "Commissiedebat", datum: "2026-12-16", van: null, tot: null, zaal: null, dossiers: [], ...x };
}

describe("roomKey / roomOf", () => {
  test.each([
    ["Plenaire zaal", "plenairezaal"],
    ["plenaire-zaal", "plenairezaal"],
    ["Groen van Prinstererzaal", "groenvanprinstererzaal"],
    ["Troelstrazaal", "troelstrazaal"],
  ])("%s → %s", (s, want) => {
    expect(roomKey(s)).toBe(want);
  });
  test("zaal wins; a plenary Soort without zaal means the plenaire zaal; else no room", () => {
    expect(roomOf(activity({ zaal: "Troelstrazaal" }))).toBe("troelstrazaal");
    expect(roomOf(activity({ soort: "Plenair debat (wetgeving)" }))).toBe("plenairezaal");
    expect(roomOf(activity({ soort: "Stemmingen" }))).toBe("plenairezaal");
    expect(roomOf(activity({ soort: "Gesprek" }))).toBeNull();
  });
});

describe("titleOverlap", () => {
  test.each([
    ["Tweeminutendebat Participatiewet (CD 25/11)", "Participatiewet", 1],
    [
      "Wijziging van de Omgevingswet (spoedwet vervangen omgevingswaarden stikstofdepositie door omgevingswaarden stikstofemissie) (37052) (antwoord 1e termijn en rest)",
      "Spoedwet vervangen omgevingswaarden stikstofdepositie door omgevingswaarden stikstofemissie",
      1,
    ],
    ["Sociale media en kinderrechten", "Verkeersveiligheid", 0],
    ["", "Participatiewet", 0],
  ])("%s ~ %s → %d", (a, b, want) => {
    expect(titleOverlap(a, b)).toBe(want);
  });
});

describe("matchSegments", () => {
  test("commissiedebat: same room, same title → one sure segment", () => {
    const a = activity({ onderwerp: "Sociale media en kinderrechten", zaal: "Troelstrazaal" });
    const m = matchSegments(a, [
      dd("s1", "Sociale media en kinderrechten", "2026-12-16T10:02:08+0100", "2026-12-16T14:21:48+0100", { locationName: "Troelstrazaal" }),
      dd("n1", "Natuur", "2026-12-16T15:00:00+0100", "2026-12-16T18:00:00+0100", { locationName: "Troelstrazaal" }),
    ]);
    expect(m?.segments.map((s) => s.id)).toEqual(["s1"]);
    expect(m?.zeker).toBe(true);
    expect(m?.reden).toContain("titel");
  });

  test("plenary debate split by the votes → both segments in time order, matched on dossier", () => {
    const a = activity({
      nummer: "2026A09593",
      soort: "Plenair debat (wetgeving)",
      datum: "2026-12-17",
      onderwerp: "Wijziging van de Omgevingswet (spoedwet vervangen omgevingswaarden stikstofdepositie door omgevingswaarden stikstofemissie) (37052) (antwoord 1e termijn en rest)",
      dossiers: ["37052"],
    });
    const spoedwet = "Spoedwet vervangen omgevingswaarden stikstofdepositie door omgevingswaarden stikstofemissie";
    const m = matchSegments(a, [
      dd("open", "Opening", "2026-12-17T10:15:00+0100", "2026-12-17T10:15:05+0100"),
      dd("ham", "Hamerstukken", "2026-12-17T10:15:05+0100", "2026-12-17T10:15:09+0100"),
      dd("sw2", spoedwet, "2026-12-17T14:28:00+0100", "2026-12-17T15:02:27+0100", { dossierIds: ["37052"] }),
      dd("stem", "Stemmingen", "2026-12-17T14:12:00+0100", "2026-12-17T14:26:00+0100"),
      dd("sw1", spoedwet, "2026-12-17T10:15:10+0100", "2026-12-17T14:11:00+0100", { dossierIds: ["37052"] }),
      dd("ea", "Energiearmoede", "2026-12-17T15:02:30+0100", "2026-12-17T19:00:00+0100"),
    ]);
    expect(m?.segments.map((s) => s.id)).toEqual(["sw1", "sw2"]);
    expect(m?.reden).toContain("dossier");
  });

  test("no title or dossier match: nearest start within 2 h, not sure; no planned time → null", () => {
    const cands = [dd("x", "Iets anders", "2026-12-16T13:05:00+0100", "2026-12-16T14:00:00+0100"), dd("y", "Nog iets", "2026-12-16T18:00:00+0100", "2026-12-16T19:00:00+0100")];
    const m = matchSegments(activity({ onderwerp: "Onbekend onderwerp", van: "2026-12-16T13:00:00+01:00" }), cands);
    expect(m?.segments.map((s) => s.id)).toEqual(["x"]);
    expect(m?.zeker).toBe(false);
    expect(m?.reden).toBe("tijd");
    expect(matchSegments(activity({ onderwerp: "Onbekend onderwerp" }), cands)).toBeNull();
    expect(matchSegments(activity({ onderwerp: "Onbekend onderwerp", van: "2026-12-16T22:00:00+01:00" }), cands)).toBeNull();
  });
});

describe("speakerTurns", () => {
  test("a turn runs to the next speaker event; same person again is merged", () => {
    const events: DdEvent[] = [
      { eventStart: "2026-12-16T10:05:00+0100", eventType: "debate_end", objectId: "d" },
      { eventStart: "2026-12-16T10:02:00+0100", eventType: "speaker", objectId: "A" },
      { eventStart: "2026-12-16T10:00:00+0100", eventType: "speaker", objectId: "A" },
      { eventStart: "2026-12-16T10:01:00+0100", eventType: "interrupter", objectId: "B" },
      { eventStart: "2026-12-16T10:03:00+0100", eventType: "speaker", objectId: "A" },
    ];
    const turns = speakerTurns(dd("d", "Debat", "2026-12-16T10:00:00+0100", "2026-12-16T10:05:00+0100", { events }));
    expect(turns).toEqual([
      { personId: "A", rol: "spreker", van: "2026-12-16T10:00:00+0100", tot: "2026-12-16T10:01:00+0100" },
      { personId: "B", rol: "interrumpant", van: "2026-12-16T10:01:00+0100", tot: "2026-12-16T10:02:00+0100" },
      { personId: "A", rol: "spreker", van: "2026-12-16T10:02:00+0100", tot: "2026-12-16T10:05:00+0100" },
    ]);
  });
  test("the last turn of a running debate has no end", () => {
    const events: DdEvent[] = [{ eventStart: "2026-12-17T15:02:30+0100", eventType: "chairman", objectId: "C" }];
    const turns = speakerTurns(dd("d", "Debat", "2026-12-17T15:02:30+0100", "", { endedAt: null, events }));
    expect(turns).toEqual([{ personId: "C", rol: "voorzitter", van: "2026-12-17T15:02:30+0100", tot: null }]);
  });
});
