import { describe, expect, test } from "bun:test";
import { compactEvent, dayBefore, endedByEvents, type RawEvent } from "../../../src/sources/roo/events.ts";

const ID = "https://identifier.overheid.nl/tooi/id/";
const DEF = "https://identifier.overheid.nl/tooi/def/ont/";

const merger = {
  tijdstipWijziging: "2023-01-01T00:00:00+01:00",
  generated: [`${ID}gemeente/gm1992`],
  invalidated: [`${ID}gemeente/gm0501`, `${ID}gemeente/gm0530`, `${ID}gemeente/gm0614`],
  type: `${DEF}Samenvoeging`,
  uri: `${ID}gemeente/wzg_1`,
};

const rename = {
  tijdstipWijziging: "2027-01-01T00:00:00+01:00",
  tijdstipRegistratie: "2026-12-15T11:14:15+01:00",
  used: [`${ID}gemeente/gm0893`],
  invalidated: [`${ID}gemeente/hv_13185323`],
  type: `${DEF}Toestandswijziging`,
  uri: `${ID}gemeente/wzg_13185323`,
  heeftJuridischeGrondslag: ["https://zoek.officielebekendmakingen.nl/stb-2026-1.html"],
};

describe("change events", () => {
  test("a merger: who ended, who is new", () => {
    expect(compactEvent(merger)).toEqual({
      id: "gemeente/wzg_1",
      soort: "Samenvoeging",
      datum: "2023-01-01",
      opgeheven: ["gm0501", "gm0530", "gm0614"],
      nieuw: ["gm1992"],
      blijft: [],
    });
  });

  test("a state change: the historical version is not an organisation that ended", () => {
    expect(compactEvent(rename)).toEqual({
      id: "gemeente/wzg_13185323",
      soort: "Toestandswijziging",
      datum: "2027-01-01",
      geregistreerd: "2026-12-15",
      opgeheven: [],
      nieuw: [],
      blijft: ["gm0893"],
      versie: "hv_13185323",
      grondslag: ["https://zoek.officielebekendmakingen.nl/stb-2026-1.html"],
    });
  });

  test("a correction note is kept", () => {
    const e = compactEvent({ tijdstipWijziging: "2025-07-22T00:00:00+02:00", editorialNote: "Correctie: negeren.", type: `${DEF}Opheffing`, uri: `${ID}oorg/wzg_2` });
    expect(e?.opmerking).toBe("Correctie: negeren.");
    expect(e?.opgeheven).toEqual([]);
  });

  test("some registrations of a new body have no date of change: kept, with an empty date", () => {
    const e = compactEvent({ generated: [`${ID}oorg/oorg12371`], tijdstipRegistratie: "2025-05-26T13:29:12+02:00", type: `${DEF}Oprichting`, uri: `${ID}oorg/wzg_3` });
    expect(e?.datum).toBe("");
    expect(e?.nieuw).toEqual(["oorg12371"]);
    expect(endedByEvents([{ ...e!, opgeheven: ["oorg12371"] }], "2026-12-22").size).toBe(0);
  });

  test("anything else is not an event", () => {
    const answer = { message: "Niet gevonden" };
    expect(compactEvent(answer as RawEvent)).toBeUndefined();
  });

  test("the last day is the day before the change", () => {
    expect(dayBefore("2023-01-01")).toBe("2022-12-31");
    expect(dayBefore("2022-03-24")).toBe("2022-03-23");
  });

  test("an organisation has ended only once the date of the event has come", () => {
    const events = [compactEvent(merger)!, { ...compactEvent(merger)!, datum: "2027-01-01", opgeheven: ["gm1696"] }];
    const ended = endedByEvents(events, "2026-12-22");
    expect(ended.get("gm0501")).toBe("2022-12-31");
    expect(ended.has("gm1696")).toBe(false);
  });

  test("a state change whose version id has the code before it (seen on ws0155)", () => {
    const e = compactEvent({ ...rename, used: [`${ID}waterschap/ws0155`], invalidated: [`${ID}waterschap/ws0155_hv04193490`] });
    expect(e?.versie).toBe("ws0155_hv04193490");
    expect(e?.opgeheven).toEqual([]);
  });

  test("an editorial note is cleaned like a description: no e-mail address or mobile number", () => {
    const e = compactEvent({ ...merger, editorialNote: "Vraag het iemand@example.org of bel (06) 12 34 56 78." });
    expect(e?.opmerking).toBe("Vraag het [e-mail] of bel [telefoon].");
  });
});
