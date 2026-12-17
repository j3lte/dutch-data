/** Matching Kamer activiteiten to Debat Direct segments, and speaker turns (src/sources/tk/video-match.ts). */
import { describe, expect, test } from "bun:test";
import type { DdDebate, DdEvent } from "../../../src/sources/tk/debatdirect.ts";
import { inRoom, matchSegments, roomKey, roomOf, speakerTurns, type TkActivity, titleOverlap } from "../../../src/sources/tk/video-match.ts";
import { fixture } from "./tk-helpers.ts";

function dd(id: string, name: string, startedAt: string, endedAt: string, extra: Partial<DdDebate> = {}): DdDebate {
  return { id, name, slug: id, debateDate: startedAt.slice(0, 10), startedAt, endedAt, locationId: "plenaire-zaal", locationName: "Plenaire zaal", ...extra };
}

function activity(x: Partial<TkActivity>): TkActivity {
  return { nummer: "2026A1", onderwerp: "", soort: "Commissiedebat", datum: "2026-12-16", van: null, zaal: null, besloten: false, dossiers: [], ...x };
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

  test("no title or dossier match in a known room: nearest start within 2 h, not sure; no planned time → null", () => {
    const cands = [dd("x", "Iets anders", "2026-12-16T13:05:00+0100", "2026-12-16T14:00:00+0100"), dd("y", "Nog iets", "2026-12-16T18:00:00+0100", "2026-12-16T19:00:00+0100")];
    const room = { onderwerp: "Onbekend onderwerp", zaal: "Plenaire zaal" };
    const m = matchSegments(activity({ ...room, van: "2026-12-16T13:00:00+01:00" }), cands);
    expect(m?.segments.map((s) => s.id)).toEqual(["x"]);
    expect(m?.zeker).toBe(false);
    expect(m?.reden).toBe("tijd");
    expect(matchSegments(activity(room), cands)).toBeNull();
    expect(matchSegments(activity({ ...room, van: "2026-12-16T22:00:00+01:00" }), cands)).toBeNull();
  });

  test("no time-only guess without a room, or for a besloten meeting", () => {
    const cands = [dd("x", "Iets anders", "2026-12-16T13:05:00+0100", "2026-12-16T14:00:00+0100")];
    expect(matchSegments(activity({ onderwerp: "Onbekend onderwerp", van: "2026-12-16T13:00:00+01:00" }), cands)).toBeNull();
    const closed = activity({ onderwerp: "Onbekend onderwerp", van: "2026-12-16T13:00:00+01:00", zaal: "Plenaire zaal", besloten: true });
    expect(matchSegments(closed, cands)).toBeNull();
  });
});

// Real activiteiten of 2026-12-10 and 2026-12-17 against that day's Debat Direct agenda (fixtures saved 2026-12-17).
// Before the fix the Stemmingen of 12-10 matched 5 debates (its onderwerp names them), every Regeling matched every
// Regeling, and a procedurevergadering matched the other committees' ones in its room.
describe("matchSegments on real days", () => {
  const AGENDA: Record<string, DdDebate[]> = {
    "2026-12-10": (JSON.parse(fixture("dd-agenda-2026-12-10.json")) as { debates: DdDebate[] }).debates,
    "2026-12-17": (JSON.parse(fixture("dd-agenda-2026-12-17.json")) as { debates: DdDebate[] }).debates,
  };
  const SPOEDWET = "Spoedwet vervangen omgevingswaarden stikstofdepositie door omgevingswaarden stikstofemissie";
  type Row = [nummer: string, soort: string, van: string, zaal: string, besloten: boolean, onderwerp: string, want: string[] | null];
  const ROWS: Row[] = [
    ["2026A09198", "Stemmingen", "2026-12-10T15:30", "", false, "Aansluitend aan het debat over de Europese top: STEMMINGEN (over alle begrotingen, over moties ingediend bij het Tweeminutendebat Landbouw- en Visserijraad en over moties ingediend bij het Tweeminutendebat Raad Buitenlandse Zaken)", ["15:42 Stemmingen"]],
    ["2026A09090", "Regeling van werkzaamheden", "2026-12-10T13:50", "", false, "Aanvang middagvergadering: Regeling van werkzaamheden", ["13:52 Regeling van werkzaamheden"]],
    ["2026A09423", "Regeling van werkzaamheden", "2026-12-10T13:51", "", false, "Aanvang middagvergadering: Extra Regeling van werkzaamheden", ["13:53 Extra regeling van werkzaamheden"]],
    ["2026A08121", "Plenair debat (overig)", "2026-12-10T11:05", "", false, "Debat over de Europese top van 17 en 18 december 2026", ["11:17 Europese top d.d. 17-18 december 2026", "13:56 Europese top d.d. 17-18 december 2026"]],
    ["2026A09349", "Plenair debat (tweeminutendebat)", "2026-12-10T10:15", "", false, "Tweeminutendebat Landbouw- en Visserijraad d.d. 14 en 15 december 2026 (21501-32-1863)", ["10:15 Landbouw- en Visserijraad d.d. 14-15 december 2026"]],
    ["2026A01514", "Procedurevergadering", "2026-12-10T10:00", "Wttewaall van Stoetwegenzaal", false, "Procedurevergadering Financiën", ["10:00 Procedurevergadering commissie voor de Rijksuitgaven en commissie voor Financiën"]],
    ["2026A08383", "Procedurevergadering", "2026-12-10T10:00", "", false, "Procedurevergadering commissie Rijksuitgaven (Wttewaall van Stoetwegenzaal)", ["10:00 Procedurevergadering commissie voor de Rijksuitgaven en commissie voor Financiën"]],
    ["2026A04810", "Commissiedebat", "2026-12-10T10:00", "", false, "Kinderopvang - verplaatst naar 27 januari 2027", null],
    ["2026A09442", "Regeling van werkzaamheden", "2026-12-17T14:30", "", false, "Aanvang middagvergadering: Regeling van werkzaamheden", ["14:26 Regeling van werkzaamheden"]],
    ["2026A09498", "Stemmingen", "2026-12-17T14:10", "", false, "Aanvang middagvergadering: STEMMINGEN (over alle agendaonderwerpen tot en met 16 december 2026)", ["14:12 Stemmingen"]],
    ["2026A07449", "Hamerstukken", "2026-12-17T10:15", "", false, "Wijziging van de Wet op het primair onderwijs (Wet borging gegevensverwerkingen funderend onderwijs) (36903)", ["10:15 Hamerstukken"]],
    ["2026A04473", "Procedurevergadering", "2026-12-17T10:45", "Suze Groenewegzaal", false, "Procedurevergadering Defensie", ["10:46 Procedurevergadering commissie voor Defensie"]],
    ["2026A00169", "Procedurevergadering", "2026-12-17T10:15", "Klompézaal", false, "Procedurevergadering Onderwijs, Cultuur en Wetenschap", ["10:15 Procedurevergadering commissie voor Onderwijs, Cultuur en Wetenschap"]],
    ["2026A05806", "Procedurevergadering", "2026-12-17T09:00", "Suze Groenewegzaal", true, "Procedurevergadering commissie voor de Verzoekschriften en de Burgerinitiatieven", null],
    ["2026A09593", "Plenair debat (wetgeving)", "2026-12-17T10:16", "", false, "Wijziging van de Omgevingswet (spoedwet vervangen omgevingswaarden stikstofdepositie door omgevingswaarden stikstofemissie) (37052) (antwoord 1e termijn en rest)", [`10:15 ${SPOEDWET}`, `14:28 ${SPOEDWET}`]],
  ];

  function label(d: DdDebate): string {
    return `${(d.startedAt ?? d.startsAt ?? "").slice(11, 16)} ${d.name}`;
  }

  test.each(ROWS)("%s %s", (nummer, soort, van, zaal, besloten, onderwerp, want) => {
    const datum = van.slice(0, 10);
    const a = activity({ nummer, soort, datum, van: `${van}:00+01:00`, zaal: zaal || null, besloten, onderwerp });
    const m = matchSegments(a, inRoom(roomOf(a), AGENDA[datum] ?? []));
    expect(m ? m.segments.map(label) : null).toEqual(want);
    if (m) expect(m.zeker).toBe(true);
  });

  test("Stemmingen without a planned time on a day with two: both, not sure", () => {
    const a = activity({ nummer: "2026A09500", soort: "Stemmingen", datum: "2026-12-17", onderwerp: "Aansluitend schorsing (60 minuten), na de schorsing STEMMINGEN" });
    const m = matchSegments(a, inRoom(roomOf(a), AGENDA["2026-12-17"] ?? []));
    expect(m?.segments.map(label)).toEqual(["14:12 Stemmingen", "22:05 Stemmingen"]);
    expect(m?.zeker).toBe(false);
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
  test("events in the same second keep their real order (Debat Direct lists events newest first)", () => {
    const events: DdEvent[] = [
      { eventStart: "2026-12-16T10:00:05+0100", eventType: "speaker", objectId: "b" },
      { eventStart: "2026-12-16T10:00:05+0100", eventType: "chairman", objectId: "c" },
      { eventStart: "2026-12-16T10:00:00+0100", eventType: "speaker", objectId: "a" },
    ];
    const turns = speakerTurns(dd("d", "Debat", "2026-12-16T10:00:00+0100", "2026-12-16T11:00:00+0100", { events }));
    expect(turns.map((t) => `${t.personId} ${t.van.slice(11, 19)}-${t.tot?.slice(11, 19)}`)).toEqual([
      "a 10:00:00-10:00:05",
      "c 10:00:05-10:00:05",
      "b 10:00:05-11:00:00",
    ]);
  });

  test("the last turn of a running debate has no end", () => {
    const events: DdEvent[] = [{ eventStart: "2026-12-17T15:02:30+0100", eventType: "chairman", objectId: "C" }];
    const turns = speakerTurns(dd("d", "Debat", "2026-12-17T15:02:30+0100", "", { endedAt: null, events }));
    expect(turns).toEqual([{ personId: "C", rol: "voorzitter", van: "2026-12-17T15:02:30+0100", tot: null }]);
  });
});
